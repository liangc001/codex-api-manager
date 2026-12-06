const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { openWindowsConsole } = require('./windows-console.cjs');
const run = promisify(execFile);
const authNames = new Set(['AGY_ADC_AUTH', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_ACCESS_TOKEN',
  'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_GENAI_USE_GCA', 'GOOGLE_GEMINI_BASE_URL', 'GEMINI_CLI_AUTH_OVERRIDE', 'SSH_CONNECTION', 'SSH_CLIENT', 'SSH_TTY']);

function agyEnvironment(environment, proxy) {
  if (!/^http:\/\/127\.0\.0\.1:10838$/.test(proxy || '')) throw new Error('agy 专用代理尚未就绪。');
  const env = Object.fromEntries(Object.entries(environment).filter(([name]) => !authNames.has(name.toUpperCase()) && !/^(?:HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY)$/i.test(name)));
  return { ...env, HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy, NO_PROXY: 'localhost,127.0.0.1,::1' };
}

async function privateDirectory(folder) {
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  const script = String.raw`
    $ErrorActionPreference='Stop'
    $acl=[Security.AccessControl.DirectorySecurity]::new();$acl.SetAccessRuleProtection($true,$false)
    foreach($sid in @([Security.Principal.WindowsIdentity]::GetCurrent().User,[Security.Principal.SecurityIdentifier]::new('S-1-5-18'))) {
      $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
    }
    ([IO.DirectoryInfo]::new($env:SWITCHBOARD_AGY_LOGIN)).SetAccessControl($acl)
  `;
  if (process.platform === 'win32') await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { windowsHide: true, timeout: 15000, maxBuffer: 4096, env: { ...process.env, SWITCHBOARD_AGY_LOGIN: folder } });
}

async function processSnapshot() {
  const script = String.raw`
    $ErrorActionPreference='Stop'
    $rows=@(Get-CimInstance Win32_Process | ForEach-Object {
      $match=$_.Name -match '^(agy|Antigravity)(\.exe)?$' -or
        ($_.Name -match '^language_server.*\.exe$' -and $_.ExecutablePath -match '(?i)[\\/]antigravity[\\/]')
      @{id=$_.ProcessId;parent=$_.ParentProcessId;agy=[bool]$match}
    })
    ConvertTo-Json -InputObject $rows -Compress
  `;
  const result = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { windowsHide: true, timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
  return JSON.parse(result.stdout.replace(/^\uFEFF/, ''));
}

function runningFrom(rows, excluded = []) {
  const own = new Set(excluded); let added;
  do {
    added = false;
    for (const row of rows) if (own.has(row.parent) && !own.has(row.id)) { own.add(row.id); added = true; }
  } while (added);
  return rows.some(row => row.agy && !own.has(row.id));
}

class AgyCli {
  constructor({ root, home, accounts, proxy, environment = process.env, launch = openWindowsConsole, processes = processSnapshot, execute = run }) {
    Object.assign(this, { root, home, accounts, proxy, environment, launch, processes, execute });
    this.pending = null; this.completed = null; this.note = '';
  }
  async executable() {
    const candidates = [];
    if (this.environment.LOCALAPPDATA) candidates.push(path.join(this.environment.LOCALAPPDATA, 'agy/bin/agy.exe'));
    try {
      const result = await run('where.exe', ['agy.exe'], { windowsHide: true, timeout: 5000, maxBuffer: 16000, env: this.environment });
      candidates.push(...result.stdout.split(/\r?\n/).map(value => value.trim()));
    } catch {}
    for (const file of candidates) {
      if (!path.isAbsolute(file) || path.basename(file).toLowerCase() !== 'agy.exe') continue;
      const info = await fs.lstat(file).catch(() => null);
      if (info?.isFile() && !info.isSymbolicLink()) return file;
    }
    return null;
  }
  async installed() { return !!await this.executable(); }
  async requireInstallation() {
    const file = await this.executable();
    if (!file) throw new Error('未检测到 agy，请先按 Antigravity 官方说明安装。');
    return file;
  }
  async running() {
    try { return runningFrom(await this.processes(), this.pending && !this.pending.exited ? [this.pending.pid] : []); }
    catch { throw new Error('无法确认 agy 是否已退出，请稍后重试。'); }
  }
  async start(file, args, options) {
    const child = this.launch(file, args, { ...options, cancelOnOwnerExit: args.includes('--login') });
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', () => reject(new Error('无法打开 agy 终端。'))); });
    child.unref?.(); return child;
  }
  abort() { this.controller?.abort(); }
  async connection() {
    if (this.controller) throw new Error('agy 正在准备启动。');
    const controller = new AbortController(); this.controller = controller;
    try { return await this.proxy(controller.signal); }
    finally { if (this.controller === controller) this.controller = null; }
  }
  async supportsLogin(file) {
    const help = await run(file, ['acp', '--help'], { windowsHide: true, timeout: 15000, maxBuffer: 32000 });
    return /--login\s+Log in with Google interactively, then exit/.test(help.stdout + help.stderr);
  }
  async usage({ signal, onReady, readyProxy } = {}) {
    const file = await this.requireInstallation();
    const proxy = readyProxy ?? await this.proxy(signal);
    signal?.throwIfAborted(); onReady?.();
    let result, closed;
    try {
      const operation = this.execute(file, ['usage', '--json'], { cwd: this.home, env: agyEnvironment(this.environment, proxy),
        windowsHide: true, timeout: 30000, maxBuffer: 1024 * 1024, signal });
      if (operation.child) closed = new Promise(resolve => operation.child.once('close', resolve));
      result = await operation;
    } catch (error) {
      if (signal?.aborted) throw new Error('已取消额度查询。');
      if (error.killed) throw new Error('额度查询超时，请检查 agy 专用代理后重试。');
      throw new Error('额度查询失败，请检查 agy 登录和专用代理。');
    } finally { await closed; } // An abort error can precede process close; do not unlock switching early.
    try { return JSON.parse(result.stdout.replace(/^\uFEFF/, '')); }
    catch { throw new Error('agy 未返回额度数据，请更新 agy 后重试。'); }
  }
  async beginLogin(name) {
    if (this.pending || this.accounts.pending) throw new Error('请先完成或取消当前账号操作。');
    const file = await this.requireInstallation();
    await this.accounts.assertIdle();
    if (!await this.supportsLogin(file)) throw new Error('此 agy 版本不支持独立登录，请先更新 agy。');
    const proxy = await this.connection();
    const folder = path.join(this.root, 'login-' + crypto.randomUUID());
    await privateDirectory(folder);
    try {
      await this.accounts.beginLogin(name);
      const args = ['acp', '--login', '--gemini-dir', folder, '--app-data-dir', 'antigravity-cli', '--disable-telemetry'];
      const child = await this.start(file, args, { cwd: folder, env: agyEnvironment(this.environment, proxy) });
      const pending = { child, pid: child.pid, folder, exited: Number.isInteger(child.exitCode), code: child.exitCode ?? null };
      pending.closed = new Promise(resolve => {
        if (pending.exited) resolve();
        else child.once('exit', code => { pending.exited = true; pending.code = code; resolve(); });
      });
      if (child.failure) pending.error = '登录窗口状态无法确认，请关闭登录窗口后恢复原登录。';
      child.once('error', () => { pending.error = '登录窗口状态无法确认，请关闭登录窗口后恢复原登录。'; });
      this.pending = pending; this.completed = null; this.note = '';
      return this.loginState();
    } catch (error) {
      await this.accounts.recover();
      await fs.rm(folder, { recursive: true, force: true }); throw error;
    }
  }
  loginState() {
    if (this.pending) return { phase: 'waiting', message: this.pending.error || '请在新打开的 agy 窗口完成 Google 登录', canCancel: true };
    if (this.accounts.pending) return { phase: 'recovery', message: this.accounts.warning || '请恢复添加前的登录', canCancel: true, recovery: true };
    if (this.note) return { phase: 'attention', message: this.note, canCancel: false };
    return this.completed ? { phase: 'complete', id: this.completed, message: '账号已添加，原登录已恢复', canCancel: false }
      : { phase: 'idle', message: '', canCancel: false };
  }
  async pollLogin() {
    const pending = this.pending;
    if (pending?.exited) {
      try {
        let id;
        try { id = await this.accounts.finishLogin(pending.code === 0); }
        catch (error) {
          if (pending.code === 0 && /个人登录|未找到 agy 登录/.test(error.message)) await this.accounts.finishLogin(false);
          throw error;
        }
        this.completed = id || null; this.pending = null;
        this.note = id ? '' : '登录窗口已结束' + (Number.isInteger(pending.code) ? '（退出码 ' + pending.code + '）' : '') + '，已恢复原登录';
        await fs.rm(pending.folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch (error) {
        pending.error = error.message;
        if (!this.accounts.pending) {
          this.pending = null; this.note = error.message;
          await fs.rm(pending.folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        }
      }
    }
    return this.loginState();
  }
  async cancelLogin() {
    const pending = this.pending;
    if (pending && !pending.exited) {
      // Only the login-only process created by this instance, never a reused PID.
      if (!pending.child.kill()) {
        if (pending.child.hasExited?.()) pending.exited = true;
        else throw new Error('请关闭 agy 登录窗口后，再恢复原登录。');
      }
      let timer;
      try { if (!pending.exited) await Promise.race([pending.closed, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('登录窗口尚未退出，未覆盖当前凭据。')), 10000); })]); }
      finally { clearTimeout(timer); }
    }
    if (pending && this.accounts.pending?.kind === 'login') await this.accounts.finishLogin(false);
    else await this.accounts.recover();
    if (this.accounts.pending) throw new Error(this.accounts.warning || '请先关闭 agy，再恢复原登录。');
    this.pending = null; this.completed = null; this.note = '';
    if (pending) await fs.rm(pending.folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    return this.loginState();
  }
  async open() {
    if (this.pending || this.accounts.pending) throw new Error('请先完成或取消添加账号。');
    const file = await this.requireInstallation();
    const proxy = await this.connection();
    await this.start(file, ['--settings', JSON.stringify({ modelProvider: '' })], { cwd: this.home, env: agyEnvironment(this.environment, proxy) });
    return { opened: true };
  }
  async close() { if (this.pending) await this.cancelLogin(); else if (this.accounts.pending) await this.accounts.recover(); }
}

module.exports = { AgyCli, agyEnvironment, processSnapshot, runningFrom };
