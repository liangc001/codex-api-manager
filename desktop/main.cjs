const { app, BrowserWindow, clipboard, ipcMain, dialog, safeStorage, session, shell, Tray, Menu, screen } = require('electron');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { pathToFileURL } = require('node:url');
const codexRestarter = require('./restart-codex.cjs');
const { WindowLayout, initialWindowOptions, startupMode } = require('./window-layout.cjs');
const { createStartup, isStartup, shouldConnect } = require('./startup.cjs');
const { VpnClient, createVpnNetwork, childProxyEnvironment, openVpnCodex } = require('./vpn-client.cjs');
const displayName = 'API 切换台';
app.setName(displayName);

let window;
let windowLayout;
let accessWindow;
let accessMemory;
const localBundle = path.join(__dirname, '..', 'vpn/artifacts/distribution/bootstrap.enc');
const useLocalBundle = !app.isPackaged && !process.env.CODEX_MANAGER_TEST_DATA && fsSync.existsSync(localBundle);
const requiresAccess = app.isPackaged || useLocalBundle || process.env.API_SWITCHBOARD_REQUIRE_ACCESS === '1';
let manager;
let vpn;
let controller;
let storage;
let transfer;
let claudeTransfer;
let dshTransfer;
let claudeMonitor;
let gemini, geminiCli;
let agy, agyCli, agyQuota, agyQuitFailed = false;
let usageSchedule;
let sessionRepair;
let autoSessionRepair;
let finishingQuit = false;
let quitRequested = false;
let connectionProbe;
let restartingCodex = false;
let restartTask;
let updater;
let updateRequested = false;
let tray;
const startupLaunch = isStartup(process.argv);
let backgroundOnly = startupLaunch;
let restartAfterShutdown = false;
let vpnQuitFailed = false;
async function launchVpnCodex(options) {
  if (restartingCodex) throw new Error('Codex 正在启动，请稍候。');
  restartingCodex = true;
  try {
    restartTask = openVpnCodex(vpn, options, codexRestarter, async () => {
      showWindow();
      const answer = await dialog.showMessageBox(window, {
        type: 'question', title: '通过 VPN 打开 Codex', message: '重启 Codex 以使用 VPN？',
        detail: '将关闭所有 Codex 窗口并中断当前请求，请先保存工作。',
        buttons: ['取消', '重启并连接'], defaultId: 0, cancelId: 0
      });
      return answer.response === 1;
    }, () => quitRequested);
    return await restartTask;
  } finally { restartingCodex = false; restartTask = null; }
}
async function restartForDirectConnection() {
  const proxy = await vpn?.proxyUrl() || null;
  const target = await codexRestarter.probe();
  if (target.running) await codexRestarter.restart(target, { proxy });
  await storage.record('operation', { operation: 'restart-codex', outcome: 'ok' });
}
function showWindow() {
  backgroundOnly = false;
  const target = window || accessWindow;
  if (target && !target.isDestroyed()) { if (target.isMinimized()) target.restore(); target.show(); target.focus(); }
}
function hideWindow() { backgroundOnly = true; (window || accessWindow)?.hide(); }
function ensureTray() {
  if (!tray) {
    tray = new Tray(path.join(__dirname, '..', 'assets', 'icon.ico'));
    tray.setToolTip(displayName);
    tray.on('double-click', showWindow);
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '打开主窗口', click: showWindow }, { type: 'separator' }, { label: '退出', click: () => app.quit() },
    ]));
  }
}
function trayAction(action, id, client) {
  showWindow();
  if (!quitRequested && window && !window.webContents.isDestroyed()) window.webContents.send('manager:tray-action', { action, id, client });
}
let codexTrayState, claudeTrayState, dshTrayState, geminiTrayState, agyTrayState, vpnTrayState, vpnTraySignature;
function renderTray(state, client = 'codex') {
  if (!tray || tray.isDestroyed()) return;
  if (client === 'claude') claudeTrayState = state; else if (client === 'codex') codexTrayState = state;
  else if (client === 'dsh') dshTrayState = state;
  else if (client === 'gemini') geminiTrayState = state;
  else if (client === 'agy') agyTrayState = state;
  const current = codexTrayState?.profiles.find(p => p.active);
  tray.setToolTip(displayName + (current ? ` · ${current.name}` : ''));
  function group(profiles, target) {
    const groups = new Map();
    for (const p of profiles || []) {
      if (!groups.has(p.url)) groups.set(p.url, []);
      groups.get(p.url).push({ label: p.name.replace(/&/g, '&&'), type: 'checkbox', checked: p.active, enabled: p.hasKey,
        click: () => trayAction('switch', p.id, target) });
    }
    return groups.size ? [...groups].map(([url, submenu]) => ({ label: url.replace(/&/g, '&&'), submenu })) : [{ label: '暂无 API', enabled: false }];
  }
  const netState = vpnTrayState;
  const currentRegion = netState?.requestedRegion || netState?.preferredRegion || 'auto';
  const runVpn = (op, region = currentRegion) => {
    if (!quitRequested) vpn.call(op, { region }).catch(() => trayAction('vpn'));
  };
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开主窗口', click: showWindow },
    { label: '切换 Codex API', submenu: group(codexTrayState?.profiles, 'codex') },
    { label: '切换 Claude API', submenu: group(claudeTrayState?.profiles, 'claude') },
    { label: '切换 DSH API', submenu: group(dshTrayState?.profiles, 'dsh') },
    { label: '切换 agy 账号', submenu: agyTrayState?.accounts.length ? agyTrayState.accounts.map(account => ({
      label: account.name.replace(/&/g, '&&'), type: 'checkbox', checked: account.active,
      click: () => trayAction('agy-switch', account.id, 'agy'),
    })) : [{ label: '暂无 Google 账号', enabled: false }] },
    { label: '重启 Codex', click: () => trayAction('restart') },
    { label: '打开 Claude Code CLI', click: () => trayAction('restart', undefined, 'claude') },
    { label: '启动 agy', click: () => trayAction('restart', undefined, 'agy') },
    { label: 'VPN', submenu: [
      { label: '查看 VPN', click: () => trayAction('vpn') },
      { label: netState?.proxyPort ? ['已连接', netState.country, netState.latencyMs != null ? netState.latencyMs + ' ms' : null].filter(Boolean).join(' · ') : '未连接', enabled: false },
      { label: netState?.proxyPort ? '重新连接' : '连接', enabled: !!netState?.imported && !netState.busy, click: () => runVpn('connect') },
      { label: '断开 VPN', enabled: !!netState?.proxyPort || netState?.operation === 'connect', click: () => runVpn('disconnect') },
      { label: '出口地区', submenu: (netState?.regions || [{ code: 'auto', label: '自动选择' }]).map(region => ({
        type: 'checkbox', label: region.label, checked: region.code === currentRegion, enabled: !!netState?.imported && !netState.busy,
        click: () => runVpn('connect', region.code),
      })) },
      { label: '刷新延迟', enabled: !!netState?.proxyPort && !netState.busy, click: () => runVpn('latency') },
      { label: '打开 Codex', enabled: !!netState?.imported && !netState.busy, click: () => trayAction('vpn-open-codex') },
    ] },
    { label: '收起到托盘', click: hideWindow },
    { type: 'separator' }, { label: '退出', click: () => app.quit() },
  ]));
}
// 新版界面：设置环境变量 CODEX_MANAGER_UI=v2 后启用 public/v2，默认仍为旧版界面。
const htmlPath = path.join(__dirname, '..', 'public', ...(process.env.CODEX_MANAGER_UI === 'v2' ? ['v2', 'index.html'] : ['index.html']));
const trustedPage = pathToFileURL(htmlPath).href;
const executableDir = app.isPackaged ? (process.env.PORTABLE_EXECUTABLE_DIR || path.dirname(app.getPath('exe'))) : path.join(__dirname, '..');
const dataRoot = !app.isPackaged && process.env.CODEX_MANAGER_TEST_DATA ? process.env.CODEX_MANAGER_TEST_DATA : path.join(executableDir, 'data');
let storageError;
try {
  for (const folder of ['cache', 'cache/crashes', 'logs']) fsSync.mkdirSync(path.join(dataRoot, folder), { recursive: true });
  app.setPath('userData', path.join(dataRoot, 'cache'));
  app.setPath('sessionData', path.join(dataRoot, 'cache'));
  app.setPath('crashDumps', path.join(dataRoot, 'cache', 'crashes'));
  app.setAppLogsPath(path.join(dataRoot, 'logs'));
} catch { storageError = new Error('无法写入 EXE 旁的 data 文件夹，请把软件放到有写入权限的文件夹后重试。'); }
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();
else {
  app.on('second-instance', (_event, argv) => { if (!isStartup(argv)) showWindow(); });
  app.whenReady().then(async () => {
    if (storageError) throw storageError;
    ensureTray();
    const vpnHome = path.join(dataRoot, 'vpn');
    const brokerPath = app.isPackaged ? path.join(process.resourcesPath, 'vpn', 'Switchboard.Vpn.exe')
      : path.join(__dirname, '..', 'vpn/artifacts/broker/Switchboard.Vpn.exe');
    const bootstrapPath = app.isPackaged ? path.join(process.resourcesPath, 'vpn', 'bootstrap.enc')
      : process.env.API_SWITCHBOARD_TEST_BUNDLE || (useLocalBundle ? localBundle : undefined);
    const bundledVpn = require('./vpn-bundle.cjs');
    const { brokerRuntime, brokerError, brokerLaunch } = require('./broker-runtime.cjs');
    const resolveExecutable = app.isPackaged ? brokerRuntime(brokerPath, path.join(dataRoot, 'cache', 'vpn-broker'),
      require('./broker-hash.json')) : undefined;
    const resolveService = app.isPackaged ? brokerLaunch(path.join(process.resourcesPath, 'vpn', 'managed'),
      path.join(dataRoot, 'cache', 'vpn-broker'), require('./managed-hashes.json'), resolveExecutable) : undefined;
    if (resolveService) resolveService().catch(() => {});
    let bootstrapInfo, needsBootstrap = false, bootstrapWarning = '';
    if (bootstrapPath && fsSync.existsSync(bootstrapPath)) {
      bootstrapInfo = await bundledVpn.bundleInfo(bootstrapPath);
      try { needsBootstrap = await bundledVpn.needsSetup(vpnHome); }
      catch { bootstrapWarning = '现有 VPN 配置不完整，已保留，请恢复备份。'; }
    }
    const installBundledVpn = key => bundledVpn.installBundle({ bundle: bootstrapPath, home: vpnHome, key,
      validate: async folder => {
        try {
          const exe = resolveExecutable ? await resolveExecutable() : brokerPath;
          await promisify(execFile)(exe, ['--validate-data', folder], { windowsHide: true, timeout: 30000, maxBuffer: 4096 });
        } catch (e) {
          if (typeof e.code === 'string') throw Object.assign(new Error(brokerError(e)), { brokerFailure: true });
          throw e;
        }
      } });
    if (requiresAccess) {
      const { createLoginMemory } = require('./access-memory.cjs');
      accessMemory = createLoginMemory({ file: path.join(dataRoot, 'cache', 'startup-access.bin'),
        safeStorage, record: require('./access-config.cjs') });
    }
    let trusted = !!await accessMemory?.trusted();
    if (trusted && needsBootstrap) {
      const key = await accessMemory.bundleKey(bootstrapInfo.id);
      if (key) {
        try { await installBundledVpn(key); needsBootstrap = false; }
        catch { trusted = false; }
        finally { key.fill(0); }
      } else trusted = false;
    }
    if (accessMemory && !trusted) {
      const { unlockApplication } = require('./access-window.cjs');
      const accepted = await unlockApplication({ BrowserWindow, ipcMain, memory: accessMemory, onWindow: value => { accessWindow = value; },
        shouldShow: () => !backgroundOnly, closeToTray: () => !quitRequested, onHide: hideWindow,
        prepare: bootstrapInfo ? async password => {
          const key = await bundledVpn.bundleKey(password, bootstrapInfo.salt);
          try {
            if (needsBootstrap) { await installBundledVpn(key); needsBootstrap = false; }
            return { bundleId: bootstrapInfo.id, bundleKey: key };
          } catch (error) { key.fill(0); throw error; }
        } : undefined });
      if (!accepted) { app.quit(); return; }
    }
    const { Manager } = await import('../core.mjs');
    const overrides = app.isPackaged ? {} : {
      ...(process.env.CODEX_MANAGER_TEST_HOME ? { codexHome: process.env.CODEX_MANAGER_TEST_HOME } : {}),
    };
    const { StorageSettings } = await import('../storage.mjs');
    storage = new StorageSettings(dataRoot, { portable: true });
    await storage.init();
    storage.settings.interfaceMode = startupMode(storage.settings);
    const { portableCodec } = await import('../portable.mjs');
    manager = new Manager({ ...overrides, dataDir: storage.settings.dataDir, codec: await portableCodec(dataRoot) });
    manager.storage = storage;
    await manager.init();
    const { LinkStore, LINK_GROUPS } = await import('../links.mjs');
    const links = new LinkStore(dataRoot);
    const vpnFixture = !app.isPackaged && process.env.API_SWITCHBOARD_VPN_FIXTURE;
    const vpnData = path.join(vpnHome, 'data');
    const loginPath = app.isPackaged && process.env.PORTABLE_EXECUTABLE_FILE;
    let fixtureStartWithWindows = false, vpnStopped = false;
    const startup = vpnFixture ? {
      state: () => ({ supported: true, enabled: fixtureStartWithWindows, registered: fixtureStartWithWindows, blocked: false }),
      set(value) { if (typeof value !== 'boolean') throw new Error('无效的启动设置。'); fixtureStartWithWindows = value; return this.state(); },
    } : createStartup({ app, executable: loginPath });
    let startupWarning = '';
    try { startup.upgrade?.(); } catch { startupWarning = '请重新开启开机启动以更新后台启动方式。'; }
    const startupState = () => ({ ...startup.state(), connectVpn: storage.settings.startupConnectVpn !== false, notice: startupWarning });
    function vpnPreferences() {
      try { return JSON.parse(fsSync.readFileSync(path.join(vpnData, 'preferences.json'), 'utf8')); }
      catch { return {}; }
    }
    function vpnOverview(stopped = false) {
      const prefs = vpnPreferences();
      return { imported: fsSync.existsSync(path.join(vpnData, 'portable.key')), dormant: true, stopped,
        error: bootstrapWarning || (!fsSync.existsSync(path.join(vpnData, 'portable.key'))
          ? bootstrapInfo ? 'VPN 尚未就绪，请点击重试。' : '此版本缺少内置 VPN 资源，请使用官方完整版本。' : ''),
        preferredRegion: prefs.LastRegion, preferredMode: 'system',
        autoConnect: prefs.AutoConnect === true, autoRecover: prefs.AutoRecover !== false };
    }
    const vpnResult = result => {
      const signature = JSON.stringify([result.imported, result.proxyPort, result.busy, result.country, result.latencyMs, result.operation,
        result.regions, result.requestedRegion, result.preferredRegion, result.mode, result.preferredMode]);
      if (signature !== vpnTraySignature) {
        vpnTraySignature = signature;
        vpnTrayState = result;
        renderTray(null, 'vpn');
      }
      const login = startup.state();
      return { result: { ...result, startWithWindows: login.enabled, canSetStartup: login.supported } };
    };
    vpn = new VpnClient({ home: vpnHome, resolveExecutable: resolveService, executable: app.isPackaged ? path.join(process.resourcesPath, 'vpn', 'Switchboard.Vpn.exe')
      : path.join(__dirname, '..', 'vpn', 'artifacts', vpnFixture ? 'fixture' : 'broker', 'Switchboard.Vpn.exe'),
      fixtureArgs: vpnFixture ? [vpnHome, path.join(dataRoot, 'vpn-fixture-runtime'), process.env.API_SWITCHBOARD_VPN_TEST_BASE, process.env.API_SWITCHBOARD_VPN_TEST_RELAY] : undefined });
    const network = createVpnNetwork(vpn, session);
    const forPartition = scope => network(scope, (url, options) => session.fromPartition(scope).fetch(url, options));
    const { CodexInstaller, OFFICIAL_PAGE } = require('./codex-install.cjs');
    const codexInstaller = new CodexInstaller({ directory: path.join(dataRoot, 'cache', 'codex-install'),
      fetcher: forPartition('codex-install'), environment: async () => childProxyEnvironment(await vpn.proxyUrl()) });
    const { MonitorController } = await import('../monitor.mjs');
    const { createMonitorRequester } = require('./monitor-transport.cjs');
    controller = new MonitorController(manager, { requester: createMonitorRequester({ fetch: forPartition('codex-monitor-network') }) });
    await controller.init();
    const { TransferService } = await import('../transfer.mjs');
    const { ClaudeManager, ClaudeMonitor, claudeProfile } = await import('../claude.mjs');
    const claude = new ClaudeManager({ dataDir: manager.dataDir, codec: manager.codec });
    await claude.init();
    claude.storage = storage;
    const { DshManager, dshProfile } = await import('../dsh.mjs');
    const { dshRuntimeRoots } = require('./dsh-install.cjs');
    const dsh = new DshManager({ dataDir: manager.dataDir, codec: manager.codec, bundleRoots: dshRuntimeRoots });
    await dsh.init();
    app.once('will-quit', () => dsh.forward?.close());
    dsh.storage = storage;
    const { healthReport, repairHealth } = await import('../health.mjs');
    // DSH 无 Codex 式请求监控；提供只读 stub 供 metrics/诊断使用，避免误用 Codex 监控。
    const dshMonitor = { enabled: false, recoveryWarning: '', active: new Map(),
      summary: () => ({ enabled: false, active: 0, peak: 0, startedAt: null, rpm: 0, provider: {}, recent: [], recoveryWarning: '' }) };
    const { GeminiAccounts, googleIdentity } = await import('../gemini.mjs');
    const { GeminiCli } = require('./gemini-cli.cjs');
    gemini = new GeminiAccounts({ dataDir: manager.dataDir, codec: manager.codec, running: () => geminiCli.running(),
      identify: tokens => googleIdentity(tokens, forPartition('gemini-identity')) });
    geminiCli = new GeminiCli({ root: path.join(dataRoot, 'cache/gemini-login'), home: path.dirname(gemini.home), accounts: gemini,
      proxyEnvironment: async () => childProxyEnvironment(await vpn.proxyUrl()) });
    await gemini.init();
    const { AgyAccounts } = await import('../agy.mjs');
    const { AgyCredentials } = require('./agy-credentials.cjs');
    const { AgyCli } = require('./agy-cli.cjs');
    agy = new AgyAccounts({ dataDir: manager.dataDir, codec: manager.codec, credentials: new AgyCredentials(), running: () => agyCli.running() });
    agyCli = new AgyCli({ root: path.join(dataRoot, 'cache/agy-login'), home: app.getPath('home'), accounts: agy,
      proxy: signal => vpn.agyProxy({ signal }) });
    await agy.init();
    const { AgyQuota } = await import('../agy-quota.mjs');
    agyQuota = new AgyQuota({ accounts: agy, query: options => agyCli.usage(options) });
    let agyInstallation, agyCheckedAt = 0, agyPolling = false;
    const agyState = async () => {
      const login = await agyCli.pollLogin();
      if (Date.now() - agyCheckedAt > 30000) { agyInstallation = await agyCli.installed(); agyCheckedAt = Date.now(); }
      const accountState = await agy.state(); renderTray(accountState, 'agy');
      return { ...accountState, ...await agyQuota.view(accountState), login, installed: agyInstallation, profiles: [], current: {},
        settings: storage.state(), dataDir: manager.dataDir, cacheDir: app.getPath('userData'), secretProtection: 'portable' };
    };
    let geminiInstallation, geminiCheckedAt = 0, geminiPolling = false;
    const geminiState = async () => {
      const login = await geminiCli.pollLogin();
      if (Date.now() - geminiCheckedAt > 30000) { geminiInstallation = await geminiCli.installed(); geminiCheckedAt = Date.now(); }
      const accountState = await gemini.state();
      renderTray(accountState, 'gemini');
      return { ...accountState, login, installed: geminiInstallation, profiles: [], current: {},
        settings: storage.state(), dataDir: manager.dataDir, cacheDir: app.getPath('userData'), secretProtection: 'portable' };
    };
    claudeMonitor = new ClaudeMonitor(claude, { requester: createMonitorRequester({ fetch: forPartition('claude-monitor-network') }) });
    const health = { agy, managers: { codex: manager, claude, dsh }, monitors: { codex: controller.monitor, claude: claudeMonitor },
      installation: () => codexInstaller.check(true), vpnStatus: () => vpn.child ? vpn.call('status') : vpnOverview(vpnStopped) };
    let wakeTimer;
    const wake = () => {
      clearTimeout(wakeTimer);
      wakeTimer = setTimeout(async () => {
        if (quitRequested) return;
        dsh.forward?.resetIdle?.();
        if (!vpn.child) return;
        try {
          const live = await vpn.call('status');
          if (!quitRequested && live.proxyPort && !live.busy && live.phase === 'connected')
            vpnResult(await vpn.call('latency'));
        } catch { /* The broker owns retries and the user's disconnect choice. */ }
      }, 2500);
    };
    require('electron').powerMonitor.on('resume', wake);
    await claudeMonitor.recover().catch(() => { claudeMonitor.recoveryWarning = 'Claude 监控配置未自动恢复，请检查 Claude 用户设置并重新打开工具。'; });
    transfer = new TransferService(manager, controller.monitor, { protectedHomes: [claude.home, dsh.home, gemini.home, agy.home] });
    claudeTransfer = new TransferService(claude, claudeMonitor, { format: 'claude-code-api-manager', validate: claudeProfile,
      serialize: ({ name, url, model, auth, adapter }) => ({ name, url, model, auth, adapter: adapter ?? 'auto' }), protectedHomes: [manager.home, dsh.home, gemini.home, agy.home] });
    dshTransfer = new TransferService(dsh, null, { format: 'dsh-api-manager', validate: dshProfile,
      serialize: ({ name, url, model, reasoningEffort, contextWindow, maxTokens, inputModalities }) => ({ name, url, model, reasoningEffort, contextWindow, maxTokens, inputModalities }), protectedHomes: [manager.home, claude.home, gemini.home, agy.home] });
    const { SessionRepair } = await import('../session-repair.mjs');
    sessionRepair = new SessionRepair(manager);
    const { AutoSessionRepair } = await import('../auto-session-repair.mjs');
    autoSessionRepair = new AutoSessionRepair(manager, storage, controller.monitor, {
      canRun: () => !quitRequested && !restartingCodex && !['downloading', 'installing'].includes(updater?.status.phase),
      onChange: value => { if (window && !window.webContents.isDestroyed()) window.webContents.send('manager:auto-session-repair', value); },
    });
    await autoSessionRepair.init();
    const { Updater } = await import('../updater.mjs');
    updater = new Updater({ version: app.getVersion(), root: path.join(dataRoot, 'cache', 'updates'),
      target: app.isPackaged && process.env.PORTABLE_EXECUTABLE_FILE ? process.env.PORTABLE_EXECUTABLE_FILE : null,
      fetcher: forPartition('codex-update-network') });
    const { updateNotice } = require('../package.json');
    let noticeScanUntil, nextNoticeScan = 0, noticeShown = false;
    const { UsageSchedule, usageRefreshIntervals } = await import('../usage-schedule.mjs');
    usageSchedule = new UsageSchedule(async signal => {
      const paused = () => signal.aborted || quitRequested || updater.status.phase === 'installing';
      if (paused()) return;
      const changed = client => {
        if (!paused() && window && !window.webContents.isDestroyed()) window.webContents.send('manager:usage-refreshed', client);
      };
      // agy uses the current login and its existing dedicated connection.
      const readyProxy = vpn.readyAgyProxy();
      if (readyProxy && !agyQuota.busy && !agy.pending && !agy.warning && await agyCli.installed().catch(() => false) && !paused()) {
        const result = await agyQuota.refresh({ signal, readyProxy }).catch(() => null);
        if (result?.ok) changed('agy');
      }
      for (const [client, accountManager] of [['codex', manager], ['claude', claude]]) {
        const fetcher = network(client + '-usage');
        let updated = false;
        for (const profile of accountManager.store.profiles) {
          if (paused()) break;
          if (!profile.encryptedKey || profile.adapter === 'none') continue;
          if (await accountManager.refreshInBackground(profile, fetcher, signal).catch(() => false)) updated = true;
        }
        if (updated) changed(client);
      }
    });
    usageSchedule.configure(storage.settings.usageRefreshMinutes);
    await storage.record('startup');
    // Only the trusted editor can request a saved key; general state never includes secrets.
    ipcMain.handle('manager:request', async (event, route, data) => {
      if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || event.senderFrame.url !== trustedPage) {
        return { error: '不允许外部页面访问。' };
      }
      try {
        if (typeof route !== 'string' || JSON.stringify(data ?? {}).length > 32000) throw new Error('请求格式不正确。');
        const input = data || {};
        if (input.client !== undefined && !['codex', 'claude', 'dsh', 'gemini', 'agy'].includes(input.client)) throw new Error('客户端类型无效。');
        const isClaude = input.client === 'claude';
        const isDsh = input.client === 'dsh';
        const targetManager = isClaude ? claude : isDsh ? dsh : manager, targetMonitor = isClaude ? claudeMonitor : isDsh ? dshMonitor : controller.monitor;
        if (isDsh && ['monitor', 'restart-codex', 'set-global-provider', 'apply-session-repair', 'undo-session-repair', 'auto-session-repair-settings'].includes(route)) throw new Error('此操作仅适用于 Codex。');
        if (route === 'switch-official' && input.client !== 'codex') throw new Error('官方账号入口仅适用于 Codex。');
        if (route === 'cancel-models' && isDsh) { dsh.cancelModels(); return { ok: true }; }
        if (route === 'login-status') return { enabled: requiresAccess, remembered: !!await accessMemory?.trusted() };
        if (route === 'forget-login') {
          await accessMemory?.forget();
          return { ok: true };
        }
        if (route === 'metrics') return targetMonitor.summary();
        if (route === 'local-skills' || route === 'open-skill' || route === 'copy-skill') {
          const homes = { codex: manager.home, claude: claude.home, dsh: dsh.home };
          const { scanSkills, openSkill, copySkill } = require('./skills.cjs');
          if (route === 'local-skills') return await scanSkills(homes);
          if (route === 'copy-skill') {
            const answer = await dialog.showMessageBox(window, { type: 'question', buttons: ['取消', '复制'],
              defaultId: 0, cancelId: 0, message: '将 ' + input.name + ' 从 ' + input.client + ' 复制到 ' + input.target + '？',
              detail: '将复制整个技能目录，包括脚本和本地配置。请确认来源可信。' });
            if (answer.response !== 1) return { canceled: true };
            await copySkill(homes, input);
            return { ok: true };
          }
          await openSkill(homes, input, shell);
          return { ok: true };
        }
        if (route === 'local-history') return { result: await require('./history.cjs').history(input.client, app.isPackaged) };
        if (route === 'export-usage') {
          const csv = require('./history.cjs').usageCsv(input.rows);
          const chosen = await dialog.showSaveDialog(window, { title: '导出本机统计', defaultPath: 'usage.csv',
            filters: [{ name: 'CSV', extensions: ['csv'] }] });
          if (chosen.canceled) return { canceled: true };
          await fs.writeFile(chosen.filePath, csv, 'utf8');
          return { ok: true };
        }
        if (route === 'model-catalog') return { result: require('../assets/model-reference.json') };
        if (route === 'model-reference') {
          const catalog = require('../assets/model-reference.json');
          return { result: typeof input.model === 'string' && Object.hasOwn(catalog, input.model) ? catalog[input.model] : null };
        }
        if (route === 'update-status') return updater.state();
        if (route === 'update-completion-notice') {
          if (noticeShown || !app.isPackaged || !window.isVisible() || updateNotice?.version !== app.getVersion()) return {};
          const now = Date.now();
          noticeScanUntil ??= now + 20_000;
          if (now > noticeScanUntil || now < nextNoticeScan) return {};
          nextNoticeScan = now + 2000;
          if (!await updater.cleanCompleted()) return {};
          noticeShown = true;
          return { notice: updateNotice };
        }
        if (route === 'update-release-notes') {
          await shell.openExternal('https://github.com/liangc001/codex-api-manager/releases/tag/v' + app.getVersion());
          return { ok: true };
        }
        if (route === 'cancel-update') return await updater.cancelDownload();
        if (quitRequested) throw new Error('程序正在等待请求完成并退出。');
        if (route === 'health-check') return { rows: await healthReport(health) };
        if (route === 'network-online') { wake(); return { ok: true }; }
        if (route === 'cancel-test') { connectionProbe?.abort(); return { ok: true }; }
        if (route === 'history-list' || route === 'history-restore') {
          if (!['codex','claude','dsh'].includes(input.client)) throw new Error('请选择客户端。');
          const tx = targetManager.officialTransaction || targetManager.transaction;
          if (route === 'history-list') return { rows: tx.history().map(({ id, time, kind }) => ({ id, time, kind })) };
          const point = tx.history().find(h => h.id === input.id);
          if (!point) throw new Error('恢复点已失效。');
          const answer = await dialog.showMessageBox(window, { type: 'question', title: '恢复配置',
            message: '恢复 ' + input.client + ' 在 ' + new Date(point.time).toLocaleString() + ' 操作前的配置和登录信息？',
            detail: '请先关闭对应客户端。当前配置将保留为新恢复点。', buttons: ['取消','恢复'], defaultId: 0, cancelId: 0 });
          if (answer.response !== 1) return { canceled: true };
          await targetManager.exclusive(async () => {
            if (quitRequested || targetMonitor.enabled || targetMonitor.active.size || targetMonitor.recoveryWarning || targetManager.legacyRecovery)
              throw new Error('请先关闭监控、等待请求结束并解决配置冲突。');
            await tx.restorePoint(point.id);
          });
          return { ok: true };
        }
        if (route === 'tunnel-list') return { rows: await dsh.exclusive(() => dsh.tunnels()) };
        if (route === 'tunnel-save') {
          await dsh.exclusive(() => dsh.saveTunnel(input));
          return { ok: true };
        }
        if (route === 'open-dsh') {
          const [root] = await dshRuntimeRoots();
          if (!root || await shell.openPath(path.resolve(root, '../../../..', 'DeepSeek Harness.exe')))
            throw new Error('请手动打开 DeepSeek Harness。');
          return { ok: true };
        }
        if (route === 'health-repair') return { done: await repairHealth(health, input.fixes) };
        if (route === 'check-update') return await updater.check();
        if (updater.status.phase === 'installing') throw new Error('软件正在安装更新，请稍候。');
        if ((route === 'state' && input.client === 'agy') || route === 'agy-state') return agy.exclusive(agyState);
        if (route === 'agy-refresh-quota') return await agyQuota.refresh();
        if (route === 'agy-cancel-quota') { agyQuota.cancel(); return { ok: true }; }
        if (route === 'agy-install-guide') { await shell.openExternal('https://antigravity.google/docs/install'); return { ok: true }; }
        if (route === 'agy-cancel-login') agyCli.abort();
        if (route === 'agy-recover') {
          if (agyQuota.busy) throw new Error('请先取消额度查询。');
          const answer = await dialog.showMessageBox(window, { type: 'warning', message: '恢复添加账号前的登录？',
            detail: '请先关闭 agy 和 Antigravity。当前不同的凭据会加密备份。', buttons: ['取消', '恢复原登录'], defaultId: 0, cancelId: 0 });
          if (answer.response !== 1) return { canceled: true };
          return agy.exclusive(async () => { await agy.recover({ force: true }); return { ok: !agy.pending }; });
        }
        const agyActions = { 'agy-login': () => agyCli.beginLogin(input.name), 'agy-cancel-login': () => agyCli.cancelLogin(),
          'agy-save-current': () => agy.saveCurrent(input.name), 'agy-switch': () => agy.switchTo(input.id),
          'agy-restore': () => agy.restore(), 'agy-rename': () => agy.rename(input.id, input.name), 'agy-remove': () => agy.remove(input.id),
          'open-agy-cli': () => agyCli.open() };
        if (Object.hasOwn(agyActions, route)) return agy.exclusive(async () => {
          if (agyQuota.busy) throw new Error('请先取消额度查询。');
          const result = await agyActions[route](); if (route !== 'agy-login') agyCli.completed = null; return { ok: true, result };
        });
        if ((route === 'state' && input.client === 'gemini') || route === 'gemini-state') return gemini.exclusive(geminiState);
        if (route === 'gemini-install-guide') { await shell.openExternal('https://github.com/google-gemini/gemini-cli#installation'); return { ok: true }; }
        const geminiActions = {
          'gemini-login': () => geminiCli.beginLogin(input.name),
          'gemini-cancel-login': () => geminiCli.cancelLogin(),
          'gemini-save-current': () => gemini.saveCurrent(input.name),
          'gemini-switch': () => gemini.switchTo(input.id),
          'gemini-restore': () => gemini.restore(),
          'gemini-rename': () => gemini.rename(input.id, input.name),
          'gemini-remove': () => gemini.remove(input.id),
          'open-gemini-cli': () => geminiCli.open(),
        };
        if (Object.hasOwn(geminiActions, route)) return gemini.exclusive(async () => {
          const result = await geminiActions[route]();
          if (route !== 'gemini-login') geminiCli.completed = null;
          return { ok: true, result };
        });
        if (['gemini', 'agy'].includes(input.client) && ['read-key', 'save', 'delete', 'undo-delete', 'favorite', 'switch', 'restore', 'import', 'refresh',
          'metrics', 'monitor', 'list-models', 'test-connection', 'export-diagnostics', 'preview-import', 'apply-import', 'export-profiles', 'discard-import', 'restart-codex'].includes(route))
          throw new Error('这里仅管理 Google 登录账号。');
        if (route === 'codex-installation') return await codexInstaller.check(input.refresh === true);
        if (route === 'install-codex') return await codexInstaller.start();
        if (route === 'codex-official-page') { await shell.openExternal(OFFICIAL_PAGE); return { ok: true }; }
        if (route === 'interface-mode') {
          if (!['simple', 'full'].includes(input.mode)) throw new Error('界面模式无效。');
          await manager.exclusive(() => storage.update({ ...storage.settings, interfaceMode: input.mode }, manager, controller.monitor));
          windowLayout?.setMode(input.mode);
          return { mode: storage.settings.interfaceMode };
        }
        if (route === 'window-dialog') {
          if (typeof input.open !== 'boolean') throw new Error('窗口状态无效。');
          windowLayout?.setExpanded(input.open); return { ok: true };
        }
        if (route === 'links') return { links: await links.list(), groups: LINK_GROUPS };
        if (route === 'links-save') return { links: await links.save(input) };
        if (route === 'links-delete') return { links: await links.remove(input.id) };
        if (route === 'links-pin') return { links: await links.setPinned(input.id, input.pinned) };
        if (route === 'links-open') {
          const url = await links.resolve(input.id);
          try { await shell.openExternal(url); }
          catch { throw new Error('无法打开浏览器，请稍后重试。'); }
          return { ok: true };
        }
        if (route === 'vpn-overview') {
          return vpnResult(vpn.child ? await vpn.call('status') : vpnOverview(vpnStopped));
        }
        if (route === 'vpn-prepare') {
          if (!bootstrapInfo) throw new Error('此版本缺少内置 VPN 资源，请使用官方完整版本。');
          if (vpn.child) return vpnResult(await vpn.call('status'));
          const key = await accessMemory?.bundleKey(bootstrapInfo.id);
          if (!key) throw new Error('请重新打开软件，输入启动密码以准备 VPN。');
          try { await installBundledVpn(key); bootstrapWarning = ''; }
          finally { key.fill(0); }
          return vpnResult(vpnOverview(vpnStopped));
        }
        if (route === 'vpn-startup') {
          startup.set(input.value);
          return vpnResult(vpn.child ? await vpn.call('status') : vpnOverview(vpnStopped));
        }
        if (route === 'startup-settings') return startupState();
        if (route === 'startup-set') { startup.set(input.value); startupWarning = ''; return startupState(); }
        if (route === 'startup-connect-vpn') {
          if (typeof input.value !== 'boolean') throw new Error('无效的启动设置。');
          await manager.exclusive(() => storage.update({ ...storage.settings, startupConnectVpn: input.value }, manager, controller.monitor));
          return startupState();
        }
        if (['vpn-import-clash', 'vpn-import-v2ray'].includes(route)) {
          const clash = route === 'vpn-import-clash';
          const title = clash ? '选择 Clash 配置文件' : '选择原 v2rayN 文件夹';
          const chosen = await dialog.showOpenDialog(window, { title, properties: [clash ? 'openFile' : 'openDirectory'],
            ...(clash ? { filters: [{ name: 'Clash YAML', extensions: ['yaml', 'yml'] }] } : {}) });
          if (chosen.canceled) return { canceled: true };
          const answer = await dialog.showMessageBox(window, { type: 'warning', buttons: ['取消', '导入'], defaultId: 0, cancelId: 0,
            message: '替换切换台中的对应线路配置？', detail: '原 VPN 和所选文件不会被修改。' });
          if (answer.response !== 1) return { canceled: true };
          vpnStopped = false;
          return vpnResult(await vpn.call(route.slice(4), { directory: chosen.filePaths[0] }));
        }
        if (route === 'vpn-diagnostics') {
          clipboard.writeText(JSON.stringify(await vpn.call('diagnostics'), null, 2));
          return { ok: true };
        }
        const vpnCommands = new Set(['status', 'regions', 'connect', 'disconnect', 'cancel-connect', 'benchmark', 'cancel-benchmark', 'latency',
          'open-codex', 'shutdown', 'set-preference', 'check-sources', 'update-researchlab']);
        if (route === 'vpn-open-codex') {
          if (vpnFixture) throw new Error('测试模式不启动外部应用。');
          const outcome = await launchVpnCodex({ region: input.region });
          if (outcome.canceled) return outcome;
          vpnStopped = false;
          return { ...vpnResult(await vpn.call('status')), ...outcome };
        }
        if (route.startsWith('vpn-') && vpnCommands.has(route.slice(4))) {
          const result = await vpn.call(route.slice(4), { region: input.region, key: input.key, value: input.value });
          vpnStopped = route === 'vpn-shutdown';
          return vpnResult(vpnStopped ? vpnOverview(true) : result);
        }
        if (route === 'install-update') {
          if (!await updater.prepare()) return { canceled: true };
          updateRequested = true;
          setTimeout(() => app.quit(), 250);
          return { ok: true };
        }
        if (route === 'codex-status') {
          try {
            const target = await codexRestarter.probe();
            return { running: target.running, startedAt: target.startedAt ?? null };
          } catch { return { running: null, startedAt: null }; }
        }
        if (route === 'state') return await targetManager.exclusive(async () => {
          const current = isClaude ? await claude.state() : isDsh ? await dsh.state() : await controller.state();
          if (isClaude && claudeMonitor.enabled) {
            for (const p of current.profiles) p.active = p.id === claudeMonitor.profile.id;
            current.current = { url: claudeMonitor.profile.url, model: claudeMonitor.profile.model };
            current.canRestore = false;
          }
          renderTray(current, isClaude ? 'claude' : isDsh ? 'dsh' : 'codex');
          return { ...current, monitor: isDsh ? null : targetMonitor.summary(), settings: storage.state(), cacheDir: app.getPath('userData'), secretProtection: 'portable' };
        });
        if (isClaude && route === 'monitor') {
          return { ok: true, result: await claude.exclusive(async () => {
            if (input.enabled === true && !claudeMonitor.enabled) {
              const active = (await claude.state()).profiles.find(p => p.active);
              await claudeMonitor.enable(active?.id);
            } else if (input.enabled === false) await claudeMonitor.disable();
          }) };
        }
        if (route === 'auto-session-repair-status') return autoSessionRepair.state();
        if (route === 'auto-session-repair-details') return autoSessionRepair.details();
        if (route === 'global-provider-options') return await manager.exclusive(async () => {
          const result = await manager.globalProviderOptions();
          try { result.options = [...new Set([...result.options, ...await sessionRepair.providerIds()])].sort(); } catch { /* Configuration options remain usable if history is unavailable. */ }
          return result;
        });
        if (route === 'set-global-provider') return await manager.exclusive(async () => {
          if (controller.monitor.enabled || controller.monitor.active.size || controller.monitor.recoveryWarning) throw new Error('请先关闭请求监控并等待请求结束。');
          await manager.setGlobalProvider(input.id, input.revision);
          autoSessionRepair.requestCheck();
          return { ok: true };
        });
        if (route === 'check-auto-session-repair') {
          autoSessionRepair.requestCheck(); await autoSessionRepair.tick(); return autoSessionRepair.state();
        }
        if (route === 'release-session-repair') { autoSessionRepair.release(); return { ok: true }; }
        if (route === 'auto-session-repair-settings') return await manager.exclusive(async () => {
          if (typeof input.enabled !== 'boolean') throw new Error('自动兼容设置无效。');
          await storage.update({ ...storage.settings, autoSessionRepair: input.enabled }, manager, controller.monitor);
          autoSessionRepair.reset();
          setImmediate(() => autoSessionRepair.tick().catch(() => {}));
          return autoSessionRepair.state();
        });
        if (route === 'exclude-session-repair') return await manager.exclusive(async () => {
          if (typeof input.excluded !== 'boolean' || !sessionRepair.preview?.candidates.has(input.id)) throw new Error('请重新扫描后设置排除对话。');
          const ids = new Set(storage.settings.sessionRepairExclusions || []);
          if (input.excluded) ids.add(input.id); else ids.delete(input.id);
          await storage.update({ ...storage.settings, sessionRepairExclusions: [...ids] }, manager, controller.monitor);
          autoSessionRepair.reset(); return autoSessionRepair.state();
        });
        if (['scan-session-repair', 'apply-session-repair', 'undo-session-repair'].includes(route)) {
          autoSessionRepair.hold();
          return await manager.exclusive(async () => {
            if (route === 'scan-session-repair') return { result: { ...await sessionRepair.scan({ targetProvider: 'codex_api_manager', includeAligned: true }), exclusions: [...(storage.settings.sessionRepairExclusions || [])] } };
            if (controller.monitor.enabled) throw new Error('请先关闭请求监控，再修复或撤回旧对话连接。');
            const entries = route === 'apply-session-repair' ? (input.ids || []).map(id => sessionRepair.preview?.candidates.get(id)).filter(Boolean) : [];
            const target = sessionRepair.preview?.config.target;
            const result = route === 'apply-session-repair' ? await sessionRepair.apply(input) : await sessionRepair.undo();
            if (route === 'apply-session-repair') await autoSessionRepair.record(result, entries, 'manual', target);
            else await autoSessionRepair.recordUndo(result);
            if (route === 'undo-session-repair' && storage.settings.autoSessionRepair) {
              await storage.update({ ...storage.settings, autoSessionRepair: false }, manager, controller.monitor);
              autoSessionRepair.reset();
            }
            await storage.record('operation', { operation: route, outcome: 'ok' });
            return { result };
          });
        }
        if (route === 'monitor' && input.enabled === false && controller.monitor.enabled) {
          const choice = await dialog.showMessageBox(window, { type: 'question', title: '关闭请求监控',
            message: '关闭监控并重启 Codex？',
            detail: '重启会关闭 Codex 窗口并中断请求；CLI 需自行重启。',
            buttons: ['关闭并重启 Codex', '仅关闭监控', '取消'], defaultId: 0, cancelId: 2 });
          if (choice.response === 2) return { canceled: true };
          return await manager.exclusive(async () => {
            await controller.setMonitoring(false);
            await storage.record('operation', { operation: 'monitor', outcome: 'ok' });
            let restarted = false, restartFailed = false;
            if (choice.response === 0) {
              try { await restartForDirectConnection(); restarted = true; }
              catch { restartFailed = true; await storage.record('operation', { operation: 'restart-codex', outcome: 'error' }); }
            }
            return { ok: true, result: { restarted, restartFailed } };
          });
        }
        if (route === 'hide-to-tray') { hideWindow(); return { ok: true }; }
        if (route === 'open-claude-cli' && isClaude) {
          await new Promise((resolve, reject) => execFile('where.exe', ['claude'], { windowsHide: true, timeout: 5000 },
            error => error ? reject(new Error('未在 PATH 找到 Claude Code，请从已配置的终端运行 claude。')) : resolve()));
          const proxyEnv = childProxyEnvironment(await vpn.proxyUrl());
          const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !Object.hasOwn(proxyEnv, key.toUpperCase())));
          const child = spawn('cmd.exe', ['/d', '/k', 'claude'], { cwd: app.getPath('home'), env: { ...env, ...proxyEnv }, detached: true, stdio: 'ignore', windowsHide: false });
          await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', () => reject(new Error('无法打开 Claude Code CLI。'))); });
          child.unref(); return { ok: true };
        }
        if (route === 'list-models') return { ok: true, result: await targetManager.listModels(input, forPartition(isClaude ? 'claude-model-network' : isDsh ? 'dsh-model-network' : 'codex-model-network')) };
        if (route === 'test-connection') {
          const profile = targetManager.store.profiles.find(p => p.id === input.id);
          if (!profile?.encryptedKey) throw new Error('请先填写此 API 的 Key。');
          if (!profile.model) throw new Error('请先查询并选择模型，或手动填写模型 ID。');
          const confirmation = await dialog.showMessageBox(window, { type: 'question', title: '测试连接',
            message: `向“${profile.name}”发送一次“你好”？`,
            detail: `模型：${profile.model} · 会产生少量用量`,
            buttons: ['取消', '测试'], defaultId: 0, cancelId: 0 });
          if (confirmation.response !== 1) return { canceled: true };
          if (connectionProbe || quitRequested) throw new Error('请先结束当前检测。');
          const probe = connectionProbe = new AbortController();
          try {
            const current = targetManager.store.profiles.find(p => p.id === input.id);
            if (current !== profile) throw new Error('此 API 已被修改，请重新测试。');
            const result = await targetManager.testConnection(input.id, network(isClaude ? 'claude-test' : isDsh ? 'dsh-test' : 'codex-test'), probe.signal);
            if (probe.signal.aborted || !targetManager.store.profiles.includes(profile)) return { canceled: true };
            await storage.record('operation', { operation: route, outcome: result.status, profileId: input.id,
              status: result.httpStatus, durationMs: result.durationMs, errorKind: result.kind });
            return { ok: true, result };
          } finally { connectionProbe = null; }
        }
        if (route === 'export-diagnostics') {
          const chosen = await dialog.showSaveDialog(window, { title: '导出诊断信息（不含 Key 和对话）',
            defaultPath: path.join(executableDir, isClaude ? 'claude-api-diagnostics.json' : isDsh ? 'dsh-api-diagnostics.json' : 'codex-api-diagnostics.json'), filters: [{ name: '诊断信息', extensions: ['json'] }] });
          if (chosen.canceled) return { canceled: true };
          const { exportDiagnostics } = await import('../support.mjs');
          await targetManager.exclusive(() => exportDiagnostics(chosen.filePath, targetManager, storage, targetMonitor, app.getVersion(), [manager.home, claude.home, dsh.home, gemini.home, agy.home]));
          await storage.record('operation', { operation: route, outcome: 'ok' });
          return { ok: true };
        }
        if (route === 'restart-codex') {
          if (restartingCodex) throw new Error('Codex 正在重启，请稍候。');
          restartingCodex = true;
          try {
            const target = await codexRestarter.probe();
            const confirmation = await dialog.showMessageBox(window, { type: 'question', title: '重启 Codex',
              message: target.running ? '重启 Codex？' : '打开 Codex？',
              detail: target.running ? '将关闭所有窗口并中断请求。' : '',
              buttons: ['取消', target.running ? '重启' : '打开'], defaultId: 0, cancelId: 0 });
            if (confirmation.response !== 1) return { canceled: true };
            const connectionRevision = await manager.exclusive(async () => (await controller.state()).current.connectionRevision);
            // Process startup can take a minute; it must not hold the configuration queue.
            const proxy = await vpn.proxyUrl();
            if (quitRequested) throw new Error('程序正在退出，已取消启动 Codex。');
            restartTask = codexRestarter.restart(target, { proxy });
            const result = await restartTask;
            await storage.record('operation', { operation: 'restart-codex', outcome: 'ok' });
            return { ok: true, result, connectionRevision };
          } catch (error) {
            await storage.record('operation', { operation: 'restart-codex', outcome: 'error' });
            throw error;
          } finally { restartingCodex = false; restartTask = null; }
        }
        const selectedTransfer = input.client === 'claude' ? claudeTransfer : input.client === 'dsh' ? dshTransfer : transfer;
        const selectedManager = input.client === 'claude' ? claude : input.client === 'dsh' ? dsh : manager;
        if (route === 'discard-import') { selectedTransfer.discard(); return { ok: true }; }
        if (route === 'preview-import') {
          selectedTransfer.discard();
          const chosen = await dialog.showOpenDialog(window, { title: '导入配置', properties: ['openFile'], filters: [{ name: 'API 配置', extensions: ['json'] }] });
          if (chosen.canceled) return { canceled: true };
          return { preview: await selectedManager.exclusive(() => selectedTransfer.openFile(chosen.filePaths[0])) };
        }
        if (route === 'apply-import') {
          const result = await selectedManager.exclusive(() => selectedTransfer.apply(input));
          await storage.record('operation', { operation: 'import', outcome: 'ok' });
          return { ok: true, result };
        }
        if (route === 'export-profiles') {
          const chosen = await dialog.showSaveDialog(window, { title: '导出配置', defaultPath: path.join(executableDir, input.client === 'claude' ? 'claude-api-profiles.json' : input.client === 'dsh' ? 'dsh-api-profiles.json' : 'codex-api-profiles.json'), filters: [{ name: 'API 配置', extensions: ['json'] }] });
          if (chosen.canceled) return { canceled: true };
          const result = await selectedManager.exclusive(() => selectedTransfer.exportTo(chosen.filePath, input.ids));
          await storage.record('operation', { operation: 'export', outcome: 'ok' });
          return { ok: true, result };
        }
        if (route === 'open-directory') {
          const folders = { data: manager.dataDir, logs: storage.logDir, config: input.client === 'agy' ? agy.home : input.client === 'gemini' ? gemini.home : targetManager.home, settings: storage.root, cache: app.getPath('userData') };
          if (!Object.hasOwn(folders, input.kind)) throw new Error('目录类型无效。');
          await fs.mkdir(folders[input.kind], { recursive: true });
          if (await shell.openPath(folders[input.kind])) throw new Error('无法打开文件夹。');
          return { ok: true };
        }
        if (route === 'settings') {
          const result = await manager.exclusive(() => storage.update(input, manager, controller.monitor));
          if (!quitRequested) usageSchedule.configure(storage.settings.usageRefreshMinutes);
          return { ok: true, result };
        }
        if (route === 'usage-refresh-interval') {
          if (!usageRefreshIntervals.includes(input.minutes)) throw new Error('自动刷新间隔无效。');
          await manager.exclusive(async () => {
            await storage.update({ ...storage.settings, usageRefreshMinutes: input.minutes }, manager, controller.monitor);
            if (!quitRequested) usageSchedule.configure(storage.settings.usageRefreshMinutes);
          });
          return { minutes: storage.settings.usageRefreshMinutes };
        }
        if (route === 'clear-logs') {
          const result = await dialog.showMessageBox(window, { type: 'question', title: '清空日志', message: '删除当前数据目录中的所有运行日志？', buttons: ['取消', '清空日志'], defaultId: 0, cancelId: 0 });
          if (result.response === 1) await manager.exclusive(() => storage.clearLogs());
          return { ok: true, cleared: result.response === 1 };
        }
        const actions = isClaude ? {
          'read-key': async () => ({ key: await claude.readKey(input.id) }),
          save: () => {
            if (claudeMonitor.enabled && input.id === claudeMonitor.profile.id) throw new Error('请先关闭 Claude 请求监控，再编辑当前 API。');
            return claude.save(input);
          },
          delete: () => {
            if (claudeMonitor.enabled && input.id === claudeMonitor.profile.id) throw new Error('无法删除正在监控的 API。');
            return claude.remove(input.id);
          },
          'undo-delete': () => claude.undoRemove(input.token), favorite: () => claude.setFavorite(input.id, input.favorite),
          switch: async () => {
            if (claudeMonitor.recoveryWarning) throw new Error(claudeMonitor.recoveryWarning);
            const monitored = claudeMonitor.enabled;
            if (monitored) await claudeMonitor.disable();
            await claude.switchTo(input.id);
            if (monitored) await claudeMonitor.enable(input.id);
          },
          restore: () => { if (claudeMonitor.enabled) throw new Error('请先关闭 Claude 请求监控。'); return claude.restore(); },
          import: async () => { if (claudeMonitor.enabled || !await claude.importCurrent()) throw new Error('请先关闭 Claude 请求监控，并配置自定义网关与 Key。'); },
          refresh: () => claude.refresh(input.id, network('claude-usage')),
        } : isDsh ? {
          'read-key': async () => ({ key: await dsh.readKey(input.id) }),
          save: () => dsh.save(input),
          delete: () => dsh.remove(input.id),
          'undo-delete': () => dsh.undoRemove(input.token), favorite: () => dsh.setFavorite(input.id, input.favorite),
          switch: () => dsh.switchTo(input.id),
          restore: () => dsh.restore(),
          'retry-dsh-recovery': () => dsh.retryRecovery(),
          import: async () => { if (!await dsh.importCurrent()) throw new Error('当前 DSH 没有可导入的配置。'); },
          refresh: () => dsh.refresh(input.id, network('dsh-usage')),
        } : {
          'read-key': async () => ({ key: await manager.readKey(input.id) }),
          save: () => controller.save(input), delete: () => controller.remove(input.id),
          'undo-delete': () => manager.undoRemove(input.token), favorite: () => manager.setFavorite(input.id, input.favorite),
          switch: () => controller.switchTo(input.id), restore: () => controller.restore(),
          'switch-official': async () => { const result = await controller.switchOfficial(); autoSessionRepair.reset(); return result; },
          monitor: () => controller.setMonitoring(input.enabled === true),
          import: async () => { if (!await controller.importCurrent()) throw new Error('当前 Codex 没有可导入的 API 地址和 Key。'); },
          refresh: () => manager.refresh(input.id, network('codex-usage')),
        };
        if (!Object.hasOwn(actions, route)) throw new Error('不存在的操作。');
        const result = await targetManager.exclusive(async () => {
          try {
            const value = await actions[route]();
            await storage.record('operation', { operation: route, outcome: route === 'refresh' ? value.status : 'ok', profileId: input.id });
            return value;
          } catch (e) { await storage.record('operation', { operation: route, outcome: 'error', profileId: input.id }); throw e; }
        });
        return { ok: true, result };
      } catch (error) { return { error: error.code ? '读取或保存本地文件失败，请检查文件权限。' : error.message }; }
    });
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
    window = new BrowserWindow({ ...initialWindowOptions(storage.settings.interfaceMode, screen),
      title: displayName, icon: path.join(__dirname, '..', 'assets', 'icon.png'), backgroundColor: '#f4f6f5', show: false, autoHideMenuBar: true,
      webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true },
    });
    windowLayout = new WindowLayout(window, screen, storage.settings.interfaceMode);
    window.removeMenu();
    ensureTray();
    renderTray(await controller.state());
    await claude.state().then(s => renderTray(s, 'claude')).catch(() => {});
    await dsh.state().then(s => renderTray(s, 'dsh')).catch(() => {});
    renderTray(await gemini.state(), 'gemini');
    renderTray({ accounts: agy.store.accounts.map(({ id, name }) => ({ id, name, active: false })) }, 'agy');
    setInterval(async () => {
      if (quitRequested || agyPolling || !agyCli.pending) return;
      agyPolling = true;
      try { await agy.exclusive(() => agyCli.pollLogin()); } catch {} finally { agyPolling = false; }
    }, 1500).unref();
    setInterval(async () => {
      if (quitRequested || geminiPolling || !geminiCli.sessions.size) return;
      geminiPolling = true;
      try { await gemini.exclusive(() => geminiCli.pollLogin()); }
      catch {} finally { geminiPolling = false; }
    }, 2000).unref();
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', (event, url) => { if (url !== trustedPage) event.preventDefault(); });
    window.webContents.on('will-attach-webview', event => event.preventDefault());
    window.once('ready-to-show', () => {
      if (!backgroundOnly) window.show();
      accessWindow?.destroy(); accessWindow = null;
    });
    const startupVpn = vpnPreferences();
    if (shouldConnect(startupLaunch, storage.settings, startupVpn, fsSync.existsSync(path.join(vpnData, 'portable.key')))) {
      setImmediate(() => vpn.call('connect').then(vpnResult).catch(() => {
        if (window && !window.webContents.isDestroyed())
          window.webContents.send('manager:tray-action', { action: 'vpn-startup-failed' });
      }));
    }
    window.on('close', event => {
      if (!finishingQuit && !quitRequested) {
        event.preventDefault();
        hideWindow();
        return;
      }
      if (!finishingQuit && (controller.monitor.enabled || controller.monitor.active.size || claudeMonitor.enabled || claudeMonitor.active.size || ['downloading', 'installing'].includes(updater?.status.phase))) { event.preventDefault(); app.quit(); }
    });
    window.on('closed', () => { window = null; });
    await window.loadFile(htmlPath);
    setTimeout(() => autoSessionRepair.tick().catch(() => {}), 3000).unref();
    setInterval(() => autoSessionRepair.tick().catch(() => {}), 5000).unref();
    if (app.isPackaged && !process.env.CODEX_MANAGER_TEST_DATA) {
      const check = () => { if (storage.settings.autoUpdates !== false && !quitRequested) updater.check().catch(() => {}); };
      setTimeout(check, 2000).unref();
      setInterval(check, 6 * 60 * 60 * 1000).unref();
    }
  }).catch(async error => {
    if (!backgroundOnly) dialog.showErrorBox(displayName, error.code ? '无法启动，请检查本机数据目录的文件权限。' : error.message);
    else await storage?.record('startup', { outcome: 'error' });
    app.quit();
  });
}
app.on('window-all-closed', () => app.quit());
app.on('before-quit', event => {
  if (!manager) { quitRequested = true; return; }
  if (finishingQuit) return;
  event.preventDefault();
  if (quitRequested) return;
  quitRequested = true;
  connectionProbe?.abort();
  agyCli?.abort();
  agyQuota?.cancel();
  const canceledUsage = usageSchedule?.stop();
  const canceledDownload = updater?.cancelDownload();
  if (window) window.setTitle(`${displayName} · 正在等待请求完成`);
  Promise.resolve(canceledUsage).then(() => manager.exclusive(async () => {
    await canceledDownload;
    await restartTask?.catch(() => {});
    const wasMonitoring = controller?.monitor.enabled;
    const wasClaudeMonitoring = claudeMonitor?.enabled;
    transfer?.discard(); claudeTransfer?.discard(); dshTransfer?.discard();
    // An update must not wait forever for a Codex streaming response. Give it a
    // brief grace period, then cancel only monitor-owned HTTP requests.
    const monitorShutdownOptions = updateRequested ? { forceAfterMs: 5000 } : undefined;
    await controller?.monitor.shutdown(monitorShutdownOptions);
    if (gemini) await gemini.exclusive(() => geminiCli.close());
    agyQuitFailed = false;
    try { if (agy) await agy.exclusive(() => agyCli.close()); } catch (error) { agyQuitFailed = true; throw error; }
    if (claudeMonitor) await claudeMonitor.manager.exclusive(() => claudeMonitor.shutdown(monitorShutdownOptions));
    vpnQuitFailed = false;
    try { await vpn?.close(); }
    catch (error) { vpnQuitFailed = true; throw error; }
    if (wasClaudeMonitoring && !updateRequested) await dialog.showMessageBox(window, { type: 'info', title: 'Claude 监控已关闭',
      message: '请重新打开 Claude Code CLI，以恢复直连。', buttons: ['知道了'] });
    if (wasMonitoring && !updateRequested) {
      const choice = await dialog.showMessageBox(window, { type: 'info', title: '监控已自动关闭',
        message: '重启 Codex 使配置生效？',
        detail: '重启会关闭 Codex 窗口；CLI 需自行重启。',
        buttons: ['立即重启 Codex', '稍后自行重启'], defaultId: 0, cancelId: 1 });
      restartAfterShutdown = choice.response === 0;
    }
    if (restartAfterShutdown) { await restartForDirectConnection(); restartAfterShutdown = false; }
    await storage?.record('shutdown');
    if (updateRequested) await updater.launchInstaller();
  })).then(() => { finishingQuit = true; tray?.destroy(); app.quit(); }).catch(error => {
    quitRequested = false;
    usageSchedule?.configure(storage.settings.usageRefreshMinutes);
    if (restartAfterShutdown && !controller?.monitor.enabled) {
      restartAfterShutdown = false;
      showWindow();
      if (window) { window.setTitle(displayName); window.webContents.send('manager:tray-action', { action: 'monitor-stopped' }); }
      dialog.showMessageBox(window, { type: 'warning', title: '监控已关闭', message: 'Codex 重启失败，请手动重启。', buttons: ['知道了'] }).catch(() => {});
      return;
    }
    if (updateRequested) {
      updateRequested = false;
      updater.status.phase = 'error'; updater.status.message = '暂时无法完成更新，旧版本已保留；请等待请求结束后重试。';
      if (window) window.setTitle(displayName);
      return;
    }
    if (window) window.setTitle(displayName);
    dialog.showMessageBox({ type: 'warning', title: agyQuitFailed ? 'agy 登录未恢复' : vpnQuitFailed ? 'VPN 清理未确认' : '监控恢复失败',
      message: agyQuitFailed ? '原登录已加密备份，请关闭 agy 后重新打开工具恢复。' : vpnQuitFailed ? '无法确认 VPN 已清理。退出后请检查 Windows 代理设置。' : '配置恢复失败。保留备份退出后，可重新打开工具重试。',
      buttons: ['返回', '保留备份并退出'], defaultId: 0, cancelId: 0 }).then(result => {
      if (result.response === 1) { finishingQuit = true; app.quit(); }
    });
  });
});
