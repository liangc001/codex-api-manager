const fs = require('node:fs');
const path = require('node:path');

// Keep the existing registration name so updates replace only our own entry.
function createStartup({ app, executable, name = 'ApiSwitchboardVpn', exists = fs.existsSync }) {
  const supported = typeof executable === 'string' && path.win32.isAbsolute(executable)
    && !/["\r\n\0]/.test(executable) && exists(executable);
  const normalize = value => path.win32.normalize(value.replace(/^"|"$/g, '')).toLowerCase();
  function state() {
    if (!supported) return { supported: false, enabled: false, registered: false, blocked: false };
    try {
      // Electron's openAtLogin checks its default entry name, not our custom name.
      // Quoted lookup is also required by Electron for paths containing spaces.
      const result = app.getLoginItemSettings({ path: '"' + executable + '"', args: [] });
      const item = result.launchItems?.find(item => item.name === name && item.scope === 'user'
        && typeof item.path === 'string' && normalize(item.path) === normalize(executable)
        && Array.isArray(item.args) && item.args.length === 0);
      return { supported: true, enabled: item?.enabled === true, registered: !!item, blocked: !!item && !item.enabled };
    } catch { return { supported: true, enabled: false, registered: false, blocked: false, error: '无法读取开机启动设置，请重试。' }; }
  }
  function set(enabled) {
    if (typeof enabled !== 'boolean') throw new Error('无效的启动设置。');
    if (!supported) throw new Error('请从便携 EXE 打开软件后设置开机启动。');
    try { app.setLoginItemSettings({ name, path: executable, args: [], openAtLogin: enabled, enabled }); }
    catch { throw new Error('开机启动未保存，请检查系统权限后重试。'); }
    const saved = state();
    if (saved.error || (enabled ? !saved.enabled : saved.registered)) throw new Error('开机启动未保存，请重试。');
    return saved;
  }
  return { state, set };
}
module.exports = { createStartup };
