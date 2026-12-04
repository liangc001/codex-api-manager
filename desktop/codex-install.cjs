const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const restarter = require('./restart-codex.cjs');
const run = promisify(execFile);

// Windows CTA published at https://openai.com/codex/get-started/.
const OFFICIAL_INSTALLER = 'https://get.microsoft.com/installer/download/9PLM9XGG6VKS?cid=website_cta_psi';
const OFFICIAL_PAGE = 'https://openai.com/codex/get-started/';
async function verifyInstaller(file) {
  const script = `$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; Import-Module (Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.Security\\Microsoft.PowerShell.Security.psd1') -ErrorAction Stop; $s=Get-AuthenticodeSignature -LiteralPath $env:SWITCHBOARD_CODEX_INSTALLER; if($s.Status -ne 'Valid' -or $s.SignerCertificate.Subject -notmatch '(^|,\\s*)CN=Microsoft Corporation(,|$)'){exit 1}; [Console]::Out.Write('verified')`;
  try {
    const result = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { windowsHide: true, timeout: 30000, maxBuffer: 4096, env: { ...process.env, SWITCHBOARD_CODEX_INSTALLER: file } });
    if (result.stdout !== 'verified') throw new Error();
  } catch { throw new Error('安装程序签名校验未通过，未运行下载文件。'); }
}
async function launchInstaller(file, environment) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OPENAI_|ANTHROPIC_|CODEX_API_|CLAUDE_CODE_OAUTH_TOKEN$|GH_TOKEN$|GITHUB_TOKEN$|API_SWITCHBOARD_.*PASSWORD$)/i.test(key)));
  await new Promise((resolve, reject) => {
    const child = spawn(file, [], { cwd: path.dirname(file), env: { ...env, ...environment }, detached: true, stdio: 'ignore', windowsHide: false });
    child.once('error', () => reject(new Error('无法打开安装程序，请使用官方下载入口。')));
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}
class CodexInstaller {
  constructor({ directory, fetcher = fetch, detect = () => restarter.installation(), verify = verifyInstaller,
    launch = launchInstaller, environment = async () => ({}) }) {
    Object.assign(this, { directory, fetcher, detect, verify, launch, environment });
    this.state = { installed: null, version: '', phase: 'idle', progress: 0, message: '' };
    this.checkedAt = 0;
  }
  status() { return { ...this.state }; }
  async check(force = false) {
    if (this.checkTask) return this.checkTask;
    if (['downloading', 'verifying', 'launching'].includes(this.state.phase) || (!force && Date.now() - this.checkedAt < 60000)) return this.status();
    this.checkTask = (async () => {
      try {
        const result = await this.detect();
        if (typeof result.installed !== 'boolean') throw new Error();
        this.state.installed = result.installed;
        this.state.version = result.installed && typeof result.version === 'string' ? result.version.slice(0, 60) : '';
        if (result.installed) { this.state.phase = 'ready'; this.state.message = 'Codex 已安装'; }
        else if (this.state.phase === 'awaiting' && Date.now() - this.launchedAt < 10 * 60 * 1000) this.state.message = '请在官方安装窗口完成安装';
        else { this.state.phase = 'missing'; this.state.message = '尚未安装 Codex'; }
      } catch {
        this.state.installed = null; this.state.phase = 'error'; this.state.message = '检测未完成，请重试';
      }
      this.checkedAt = Date.now(); return this.status();
    })();
    try { return await this.checkTask; } finally { this.checkTask = null; }
  }
  async start() {
    if (this.task || this.state.phase === 'awaiting') return this.status();
    await this.check(true);
    if (this.task || this.state.installed !== false) return this.status();
    this.state.phase = 'downloading'; this.state.progress = 0; this.state.message = '正在下载官方安装程序';
    this.task = this.install().catch(error => { this.state.phase = 'error'; this.state.message = error.message; })
      .finally(() => { this.task = null; });
    return this.status();
  }
  async install() {
    const folder = path.join(this.directory, randomUUID()), file = path.join(folder, 'Codex-Official-Installer.exe');
    let launched = false;
    try {
      await fs.mkdir(folder, { recursive: true });
      const response = await this.fetcher(OFFICIAL_INSTALLER, { redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(90000) });
      if (!response.ok || !response.body) throw new Error('下载失败，请检查网络或使用官方下载入口。');
      const total = Number(response.headers.get('content-length'));
      if (total > 32 * 1024 * 1024) throw new Error('安装文件大小异常，已停止下载。');
      const handle = await fs.open(file, 'wx'); const reader = response.body.getReader(); let size = 0;
      try {
        while (true) {
          const { done, value } = await reader.read(); if (done) break;
          size += value.byteLength;
          if (size > 32 * 1024 * 1024) throw new Error('安装文件过大，已停止下载。');
          await handle.writeFile(value);
          this.state.progress = total > 0 ? Math.min(99, Math.round(size * 100 / total)) : 0;
        }
      } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); await handle.close(); }
      const header = await fs.open(file, 'r'); const mz = Buffer.alloc(2);
      try { await header.read(mz, 0, 2, 0); } finally { await header.close(); }
      if (size < 10000 || (total > 0 && size !== total) || mz.toString() !== 'MZ') throw new Error('安装文件不完整，未运行下载文件。');
      this.state.phase = 'verifying'; this.state.message = '正在校验官方签名';
      await this.verify(file);
      this.state.phase = 'launching'; this.state.message = '正在打开安装程序';
      await this.launch(file, await this.environment()); launched = true;
      this.state.phase = 'awaiting'; this.state.progress = 100; this.launchedAt = Date.now();
      this.state.message = '请在官方安装窗口完成安装';
    } catch (error) {
      if (/安装文件|签名校验|无法打开安装程序|下载失败/.test(error.message)) throw error;
      throw new Error('安装未完成，请检查网络或使用官方下载入口。');
    } finally { if (!launched) await fs.rm(folder, { recursive: true, force: true }).catch(() => {}); }
  }
}
module.exports = { CodexInstaller, OFFICIAL_INSTALLER, OFFICIAL_PAGE, verifyInstaller };
