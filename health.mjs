const labels = { codex: 'Codex', claude: 'Claude Code', dsh: 'DSH' };
const row = (name, status, detail, extra = {}) => ({ name, status, detail, ...extra });

async function inspectClient(id, manager, monitor) {
  const name = labels[id];
  if (id === 'dsh' && manager.transaction.status?.resolved === false) {
    return row(name, 'warn', '上次切换未完成，核对备份后恢复', manager.legacyRecovery ? {} : { fix: 'recover' });
  }
  const state = await manager.state();
  if (state.configError || monitor?.recoveryWarning) return row(name, 'warn', '配置读取或恢复失败，请核对原文件');
  if (state.conflicts?.length) return row(name, 'warn', '环境变量可能覆盖配置，请检查 ' + state.conflicts.join('、'));
  const current = state.current;
  const endpoint = current.localEndpoint || current.url;
  let active = state.profiles.find(p => p.active);
  if (monitor?.enabled) {
    if (!monitor.server?.listening || !endpoint || endpoint.replace(/\/v1$/, '') !== monitor.localUrl.replace(/\/v1$/, ''))
      return row(name, 'warn', '监控入口与配置不一致，请检查请求监控');
    active = state.profiles.find(p => p.id === monitor.profile?.id);
  }
  if (id === 'dsh' && current.url?.startsWith('http://127.0.0.1:')) {
    const { connection } = await manager.readDocs();
    const profile = await manager.forwardProfile(connection);
    if (!profile) return row(name, 'warn', '本地入口未匹配，请核对转发配置');
    if (manager.forward?.id !== profile.id || !manager.forward.listening())
      return row(name, 'warn', 'SSH 本地转发已停止', { fix: 'ssh', id: profile.id });
    if (!active) return row(name, 'warn', 'SSH 模型与保存的配置不一致，请重新切换');
  }
  if (!monitor?.enabled && id !== 'dsh' && /^http:\/\/(127\.0\.0\.1|localhost):/.test(endpoint || ''))
    return row(name, 'warn', '使用本地地址，监控未开启，请确认代理仍在运行');
  if (!active) {
    if (current.official) return row(name, 'idle', '官方入口，登录状态请在 Codex 内确认');
    return current.url ? row(name, 'warn', '当前配置未匹配，检查或导入当前 API') : row(name, 'idle', '未配置');
  }
  const test = { client: id, id: active.id };
  if (!monitor?.enabled && current.needsProfileSync) {
    const unambiguous = state.profiles.filter(p => p.url === active.url).length === 1;
    const safe = unambiguous && !current.needsProviderSync && !current.needsLegacySync && !monitor?.active.size;
    return row(name, 'warn', safe ? '按已保存的 API 恢复模型及推理强度' : '模型设置不同，请确认后重新切换',
      safe ? { fix: 'sync', id: active.id, revision: current.connectionRevision } : {});
  }
  if (!monitor?.enabled && current.needsLegacySync) return row(name, 'warn', '旧会话入口不一致，请检查全局 Provider');
  return row(name, 'ok', monitor?.enabled ? '请求监控正在监听' : id === 'dsh' && manager.forward?.id === active.id
    ? 'SSH 本地转发正在监听' : '当前配置与已保存的 API 一致', test);
}

export async function healthReport({ managers, monitors, installation, vpnStatus, agy }) {
  const checks = Object.keys(labels).map(async id => {
    const manager = managers[id];
    try { return await manager.exclusive(() => inspectClient(id, manager, monitors[id])); }
    catch { return row(labels[id], 'warn', '无法检查，请核对配置文件与密钥'); }
  });
  checks.push((async () => {
    try {
      const account = await agy.exclusive(() => agy.state());
      if (account.loginInProgress) return row('Antigravity', 'idle', '正在登录');
      if (account.configError || account.recovery) return row('Antigravity', 'warn', '请检查 agy 登录或恢复记录');
      return row('Antigravity', account.hasCurrent ? 'ok' : 'idle', account.currentSaved ? '当前登录已保存' :
        account.hasCurrent ? '当前登录尚未保存' : '未登录');
    } catch { return row('Antigravity', 'warn', '暂时无法确认登录状态'); }
  })(), (async () => {
    try {
      const { installed } = await installation();
      return row('Codex App', installed ? 'ok' : 'idle', installed ? '已安装' : installed === false ? '未检测到安装' : '暂时无法确认安装状态');
    } catch { return row('Codex App', 'warn', '安装检测失败'); }
  })(), (async () => {
    try {
      const vpn = await vpnStatus();
      if (!vpn.proxyPort) return row('VPN', 'idle', vpn.busy ? '处理中' : '未连接');
      const latency = Number.isFinite(vpn.latencyMs) ? ' · ' + vpn.latencyMs + ' ms' : '';
      if (vpn.systemRoute && vpn.systemRoute !== '已生效') return row('VPN', 'warn', '系统代理 · ' + vpn.systemRoute);
      if (vpn.healthy === false) return row('VPN', 'warn', '外网暂不可达', { latency: !vpn.busy });
      return row('VPN', 'ok', ['系统代理', vpn.country].filter(Boolean).join(' · ') + latency,
        { latency: !vpn.busy });
    } catch { return row('VPN', 'warn', '无法获取状态，请检查 VPN 服务'); }
  })());
  return Promise.all(checks);
}

export async function repairHealth({ managers, monitors }, fixes) {
  if (!Array.isArray(fixes) || !fixes.length || fixes.length > 2) throw new Error('请重新检查。');
  const done = [];
  for (const plan of fixes) {
    const id = plan.fix === 'sync' ? 'codex' : 'dsh';
    const manager = managers[id];
    try {
      await manager.exclusive(async () => {
        const live = await inspectClient(id, manager, monitors[id]);
        if (!live.fix || live.fix !== plan.fix || live.id !== plan.id || live.revision !== plan.revision) return;
        if (live.fix === 'recover') await manager.retryRecovery();
        if (live.fix === 'sync') await manager.switchTo(live.id);
        if (live.fix === 'ssh') {
          const profile = manager.store.profiles.find(p => p.id === live.id);
          if (!profile?.encryptedSsh) return;
          await manager.withForward(profile, () => {}, true);
        }
        done.push(live.fix);
      });
    } catch { /* The follow-up report exposes only sanitized status. */ }
  }
  return done;
}
