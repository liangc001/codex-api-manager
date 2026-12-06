const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const run = promisify(execFile);
const authVariables = new Set(['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_ACCESS_TOKEN', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_GEMINI_BASE_URL',
  'GEMINI_CLI_HOME', 'GEMINI_FORCE_ENCRYPTED_FILE_STORAGE', 'GOOGLE_GENAI_USE_GCA', 'GEMINI_CLI_AUTH_OVERRIDE', 'OAUTH_CALLBACK_HOST', 'NO_BROWSER']);

function googleEnvironment(environment, { loginHome, proxy = {} } = {}) {
  const result = Object.fromEntries(Object.entries(environment).filter(([name]) => !authVariables.has(name.toUpperCase()) && !Object.hasOwn(proxy, name.toUpperCase())));
  return { ...result, ...proxy, GOOGLE_GENAI_USE_GCA: 'true', GEMINI_FORCE_ENCRYPTED_FILE_STORAGE: 'false',
    OAUTH_CALLBACK_HOST: '127.0.0.1',
    ...(loginHome ? { GEMINI_CLI_HOME: loginHome } : environment.GEMINI_CLI_HOME ? { GEMINI_CLI_HOME: environment.GEMINI_CLI_HOME } : {}) };
}

async function privateDirectory(folder) {
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') return;
  const script = String.raw`
    $ErrorActionPreference='Stop'
    $acl=[Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true,$false)
    foreach($sid in @([Security.Principal.WindowsIdentity]::GetCurrent().User,[Security.Principal.SecurityIdentifier]::new('S-1-5-18'))) {
      $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
    }
    ([IO.DirectoryInfo]::new($env:SWITCHBOARD_GEMINI_FOLDER)).SetAccessControl($acl)
  `;
  await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { windowsHide: true, timeout: 15000, env: { ...process.env, SWITCHBOARD_GEMINI_FOLDER: folder }, maxBuffer: 4096 });
}

// Emit only process IDs and a boolean; command lines can contain user prompts.
async function processSnapshot() {
  const script = String.raw`
    $ErrorActionPreference='Stop'
    $all=@(Get-CimInstance Win32_Process)
    $rows=@($all | ForEach-Object {
      $match=($_.Name -match '^(node|gemini|cmd)(\.exe)?$') -and
        ($_.CommandLine -match '(?i)(@google[\\/]gemini-cli[\\/]|[\\/]gemini-cli[\\/]|(?:^|\s|[\\/])gemini(?:\.cmd|\.exe|\.js)?(?:\s|$|"))')
      @{id=$_.ProcessId;parent=$_.ParentProcessId;gemini=[bool]$match}
    })
    ConvertTo-Json -InputObject $rows -Compress
  `;
  const result = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { windowsHide: true, timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
  return JSON.parse(result.stdout.replace(/^\uFEFF/, ''));
}

function runningFrom(rows, isolated = []) {
  const excluded = new Set(isolated);
  let changed;
  do {
    changed = false;
    for (const row of rows) if (excluded.has(row.parent) && !excluded.has(row.id)) { excluded.add(row.id); changed = true; }
  } while (changed);
  return rows.some(row => row.gemini && !excluded.has(row.id));
}

class GeminiCli {
  constructor({ root, home, accounts, proxyEnvironment = async () => ({}), environment = process.env, launch, processes = processSnapshot }) {
    Object.assign(this, { root, home, accounts, proxyEnvironment, environment, processes });
    this.launch = launch || (options => spawn('cmd.exe', ['/d', '/c', 'gemini'], { ...options, detached: true, stdio: 'ignore', windowsHide: false }));
    this.sessions = new Set(); this.pending = null; this.completed = null;
  }
  async installed() {
    try {
      const result = await run('where.exe', ['gemini'], { windowsHide: true, timeout: 5000, env: this.environment, maxBuffer: 16000 });
      return result.stdout.split(/\r?\n/).some(file => path.isAbsolute(file.trim()) && /\.(cmd|exe|bat)$/i.test(file.trim()));
    } catch { return false; }
  }
  async requireInstallation() {
    if (!await this.installed()) throw new Error('未检测到 Gemini CLI，请先安装：npm install -g @google/gemini-cli');
  }
  async running() {
    try { return runningFrom(await this.processes(), [...this.sessions].filter(s => !s.exited).map(s => s.pid)); }
    catch { throw new Error('无法确认 Gemini CLI 是否已退出，请稍后重试。'); }
  }
  async start(options) {
    const child = this.launch(options);
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', () => reject(new Error('无法打开 Gemini CLI 终端。'))); });
    child.unref?.(); return child;
  }
  async beginLogin(name) {
    if (this.pending) throw new Error('已有登录正在进行，请完成或取消。');
    if (name !== undefined && (typeof name !== 'string' || name.length > 80 || /[\r\n\0]/.test(name))) throw new Error('账号名称无效。');
    await this.requireInstallation();
    const folder = path.join(this.root, 'login-' + crypto.randomUUID());
    await privateDirectory(folder);
    try {
      const settingsHome = path.join(folder, '.gemini'); await fs.mkdir(settingsHome, { mode: 0o700 });
      await fs.writeFile(path.join(settingsHome, 'settings.json'), JSON.stringify({ security: { auth: { selectedType: 'oauth-personal' } } }), { flag: 'wx', mode: 0o600 });
      const proxy = await this.proxyEnvironment();
      const child = await this.start({ cwd: folder, env: googleEnvironment(this.environment, { loginHome: folder, proxy }) });
      const session = { folder, home: settingsHome, pid: child.pid, name, exited: false };
      this.sessions.add(session); this.pending = session; this.completed = null;
      child.once('exit', () => { session.exited = true; });
      return this.loginState();
    } catch (error) { await fs.rm(folder, { recursive: true, force: true }); throw error; }
  }
  loginState() {
    return this.pending ? { phase: this.pending.error ? 'attention' : 'waiting', message: this.pending.error || '在新打开的 Gemini 终端中完成 Google 登录',
      canCancel: true } : this.completed ? { phase: 'complete', id: this.completed, message: '账号已添加，可切换使用', canCancel: false }
      : { phase: 'idle', message: '', canCancel: false };
  }
  async pollLogin() {
    const session = this.pending;
    if (session) {
      try {
        const id = await this.accounts.captureLogin(session.home, session.name);
        if (id) {
          this.completed = id; this.pending = null; session.saved = true;
          session.email = (await this.accounts.state()).accounts.find(item => item.id === id)?.email;
        }
        else if (session.exited) { session.error = '登录终端已关闭，未保存新账号。请取消后重试。'; }
      } catch (error) {
        session.error = /Google 实际账号|无法向 Google|Google 登录已过期/.test(error.message) ? error.message
          : session.exited ? '未读取到完整 Google 登录，请取消后重试。' : '';
      }
    }
    for (const saved of this.sessions) if (saved.saved && saved.email) {
      if (!this.accounts.store.accounts.some(account => account.email === saved.email)) { saved.saved = false; continue; }
      await this.accounts.captureLogin(saved.home, undefined, saved.email).catch(() => {});
    }
    await this.cleanExited();
    return this.loginState();
  }
  async cancelLogin() {
    // Stop observing only our isolated login; never sign out or kill a user's CLI.
    if (this.pending) this.pending.canceled = true;
    this.pending = null; this.completed = null;
    await this.cleanExited();
    return this.loginState();
  }
  async cleanExited() {
    for (const session of this.sessions) if (session.exited && session !== this.pending) {
      await fs.rm(session.folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      this.sessions.delete(session);
    }
  }
  async open() {
    await this.requireInstallation();
    const state = await this.accounts.state();
    if (!state.currentSaved) throw new Error('请先切换到已保存的 Google 账号。');
    const proxy = await this.proxyEnvironment();
    await this.start({ cwd: this.home, env: googleEnvironment(this.environment, { proxy }) });
    return { opened: true };
  }
  async close() { await this.cancelLogin(); }
}

module.exports = { GeminiCli, googleEnvironment, runningFrom, processSnapshot };
