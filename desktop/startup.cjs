const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const STARTUP_ARG = '--startup';
const isStartup = argv => argv.includes(STARTUP_ARG);
const shouldConnect = (startup, settings, preferences, configured) => !!configured
  && (startup ? settings.startupConnectVpn !== false : preferences.AutoConnect === true);
function legacyCommand(name) {
  const reg = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
  const text = execFileSync(reg, ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', name],
    { windowsHide: true, timeout: 3000, stdio: ['ignore', 'pipe', 'pipe'] }).toString('latin1');
  // Only inspect ASCII quotes/arguments; no dependency on the system code page.
  const command = text.match(/\bREG_SZ\s+([^\r\n]+)/)?.[1]?.trim();
  return !!command && /^"[^"]+"$/.test(command);
}

// Keep the existing registration name so updates replace only our own entry.
function createStartup({ app, executable, name = 'ApiSwitchboardVpn', exists = fs.existsSync, isLegacy = legacyCommand }) {
  const supported = typeof executable === 'string' && path.win32.isAbsolute(executable)
    && !/["\r\n\0]/.test(executable) && exists(executable);
  const normalize = value => path.win32.normalize(value.replace(/^"|"$/g, '')).toLowerCase();
  function registration() {
    const result = app.getLoginItemSettings({ path: '"' + executable + '"', args: [STARTUP_ARG] });
    return result.launchItems?.find(item => item.name === name && item.scope === 'user'
      && typeof item.path === 'string' && normalize(item.path) === normalize(executable)
      && Array.isArray(item.args) && (item.args.length === 0 || item.args.length === 1 && item.args[0] === STARTUP_ARG));
  }
  function state() {
    if (!supported) return { supported: false, enabled: false, registered: false, blocked: false };
    try {
      // Electron's openAtLogin checks its default entry name, not our custom name.
      // Quoted lookup is also required by Electron for paths containing spaces.
      const item = registration();
      return { supported: true, enabled: item?.enabled === true, registered: !!item, blocked: !!item && !item.enabled };
    } catch { return { supported: true, enabled: false, registered: false, blocked: false, error: '无法读取开机启动设置，请重试。' }; }
  }
  function set(enabled) {
    if (typeof enabled !== 'boolean') throw new Error('无效的启动设置。');
    if (!supported) throw new Error('请从便携 EXE 打开软件后设置开机启动。');
    try { app.setLoginItemSettings({ name, path: executable, args: [STARTUP_ARG], openAtLogin: enabled, enabled }); }
    catch { throw new Error('开机启动未保存，请检查系统权限后重试。'); }
    const saved = state();
    if (saved.error || (enabled ? !saved.enabled : saved.registered)) throw new Error('开机启动未保存，请重试。');
    return saved;
  }
  function upgrade() {
    if (!supported) return state();
    const item = registration();
    // Electron can echo lookup arguments in launchItems instead of the stored ones.
    return item?.enabled && isLegacy(name) ? set(true) : state();
  }
  return { state, set, upgrade };
}
module.exports = { createStartup, isStartup, shouldConnect };
