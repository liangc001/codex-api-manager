const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');

let cached;
async function dshRuntimeRoots() {
  if (cached?.length) return cached;
  const candidates = [process.env.DSH_INSTALL_DIR,
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'DeepSeek Harness')].filter(Boolean);
  // Query only executable locations, never command lines or process credentials.
  if (process.platform === 'win32') {
    const running = await new Promise(resolve => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command',
      String.raw`[Console]::OutputEncoding=[Text.UTF8Encoding]::new()
Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Path -Unique
Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*','HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue |
  Where-Object { $_.DisplayName -eq 'DeepSeek Harness' -and $_.InstallLocation -match '^[A-Za-z]:\\' } |
  ForEach-Object { Join-Path $_.InstallLocation 'DeepSeek Harness.exe' }`],
    { windowsHide: true, timeout: 3000, maxBuffer: 16000, encoding: 'utf8' }, (_error, stdout) => resolve(stdout || '')));
    for (const file of running.split(/\r?\n/).filter(Boolean)) candidates.push(path.dirname(file.trim()));
  }
  const roots = [];
  for (const dir of candidates) {
    const root = path.join(dir, 'resources', 'app.asar', 'dsh', 'node_modules');
    // Electron's filesystem reads the installed archive without extracting or launching DSH.
    if (await fs.stat(root).then(stat => stat.isDirectory(), () => false)) roots.push(root);
  }
  cached = [...new Set(roots)];
  return cached;
}
module.exports = { dshRuntimeRoots };
