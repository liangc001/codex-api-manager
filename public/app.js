const $ = id => document.getElementById(id);
let state, editingId = null, busy = false, metricsBusy = false, noticeTimer, loadGeneration = 0;
const refreshedUsage = new Set();
window.codexManager?.onUsageRefreshed?.(name => refreshedUsage.add(name));
let client = 'codex';
const isClaude = () => client === 'claude';
const isDsh = () => client === 'dsh';
const isAgy = () => client === 'agy';
const isCodex = () => client === 'codex';
let expandedMonitor = null;
function updateMonitorPanel() {
  const available = (isCodex() || isClaude()) && !!state?.monitor;
  if (!available || expandedMonitor !== client) expandedMonitor = null;
  const open = expandedMonitor === client;
  $('monitor-open').hidden = !available;
  $('monitor-open').setAttribute('aria-expanded', String(open));
  $('monitor-open').classList.toggle('enabled', !!state?.monitor?.enabled);
  $('monitor-panel').hidden = !open;
}
$('monitor-open').onclick = () => {
  expandedMonitor = expandedMonitor === client ? null : client;
  updateMonitorPanel();
  if (expandedMonitor) renderMetrics(state.monitor);
};
let transferMode, transferPreview, transferClient;
let editorGeneration = 0, editorKeyChanged = false;
let modelQueryGeneration = 0;
let favoritesOnly = false, undoDeleteToken, undoDeleteTimer;
let guideInitialized = false;
let guideStep = 0, guideProfileId = null;
let restartNeeded = false, restartDismissed = false, restartBaseline = null;
let restartChangedAt = 0, restartStatusBusy = false;
let updateState, updatePollBusy = false, updateDismissedVersion;
let restartPending = false, updateActionPending = false, updateCancelPending = false;
try { updateDismissedVersion = localStorage.getItem('update-dismissed-version'); } catch {}
try {
  restartNeeded = localStorage.getItem('restart-needed') === '1';
  restartBaseline = localStorage.getItem('restart-baseline');
  restartChangedAt = Number(localStorage.getItem('restart-changed-at')) || 0;
} catch {}
function rememberRestartBaseline(revision) {
  if (!revision) return;
  restartBaseline = revision;
  try { localStorage.setItem('restart-baseline', revision); } catch {}
}
function renderRestartReminder() {
  if (state) {
    const mode = isCodex() && state.current.official ? '官方账号' : state.monitor?.enabled ? '监控中' : /^http:\/\/127\.0\.0\.1[:/]/.test(state.current.url || '') ? '代理待恢复' : state.current.url ? '直连' : '未配置';
    const pending = isCodex() && restartNeeded;
    $('connection-status').textContent = mode + (pending ? ' · 待重启' : '');
    $('connection-status').classList.toggle('pending', pending);
    $('connection-status').dataset.mode = state.monitor?.enabled ? 'monitor' : state.current.url ? (mode === '直连' ? 'direct' : 'recovery') : 'empty';
  }
  const visible = isCodex() && restartNeeded && !!window.codexManager && !restartDismissed && !guideStep;
  $('restart-reminder').hidden = !visible;
  document.body.classList.toggle('restart-floating-open', visible);
  if (updateState) renderUpdate(updateState);
  else layoutFloatingReminders();
}
function markConnectionChange() {
  if (!restartNeeded) rememberRestartBaseline(state.current.connectionRevision);
  setRestartNeeded(true);
}
function setRestartNeeded(value) {
  $('restart-reminder').removeAttribute('data-message');
  $('restart-reminder').querySelector('p').textContent = '重新加载配置，继续你的对话。';
  restartNeeded = value; restartDismissed = false;
  restartChangedAt = value ? Date.now() : 0;
  try {
    localStorage.setItem('restart-needed', value ? '1' : '0');
    localStorage.setItem('restart-changed-at', String(restartChangedAt));
  } catch {}
  if (!value && state) rememberRestartBaseline(state.current.connectionRevision);
  renderRestartReminder();
}
async function reconcileRestartReminder() {
  if (!window.codexManager || !state || !isCodex() || document.hidden || !restartNeeded || busy || restartStatusBusy || restartPending) return;
  restartStatusBusy = true;
  const checkedAt = restartChangedAt;
  try {
    const status = await api('codex-status');
    if (!isCodex() || busy || restartPending || restartChangedAt !== checkedAt) return;
    if (status.running === false || (Number.isFinite(status.startedAt) && status.startedAt >= checkedAt)) setRestartNeeded(false);
  } catch {} finally { restartStatusBusy = false; }
}
function errorHint(message) {
  if (/401|Key 无效|认证失败/.test(message)) return '检查 Key、服务商地址和所属分组。';
  if (/403|权限/.test(message)) return '在服务商后台检查 Key 的调用或查询权限。';
  if (/429|限流/.test(message)) return '上游限流，稍后重试或更换服务商分组。';
  if (/model.*not supported|模型.*(?:不支持|不可用)/i.test(message)) return '检查模型名称及上游分组的模型权限。';
  if (/证书|连接失败|超时/.test(message)) return '检查网络、代理和 HTTPS 地址；必要时联系服务商。';
  if (/跳转/.test(message)) return '填写服务商最终 API 地址。';
  return '';
}
function startGuide() {
  guideStep = 1; guideProfileId = null;
  try { localStorage.setItem('quick-guide-dismissed', '1'); } catch {}
  renderGuide();
}
function exitGuide() {
  guideStep = 0; guideProfileId = null;
  try { localStorage.setItem('quick-guide-dismissed', '1'); } catch {}
  $('quick-guide').querySelector('details').open = false;
  renderGuide();
}
function renderGuide() {
  if (guideStep > 1 && !state?.profiles.some(p => p.id === guideProfileId && p.hasKey)) {
    guideStep = 1; guideProfileId = null;
  }
  const selected = state?.profiles.find(p => p.id === guideProfileId);
  if (guideStep === 3 && selected && !selected.active) guideStep = 2;
  $('quick-guide').hidden = !guideStep;
  $('help').setAttribute('aria-expanded', String(!!guideStep));
  document.body.classList.toggle('tutorial-open', !!guideStep);
  const descriptions = ['', '填写地址、Key 和模型，保存你的 API。',
    `切换到“${selected?.name || ''}”。`,
    window.codexManager ? '重启 Codex，让新配置生效。' : '重新打开 Codex App 或 CLI。',
    '去 Codex 发送“你好”，开始使用。'];
  $('guide-title').textContent = ['', '添加 API', '切换连接', '重启 Codex', '准备就绪'][guideStep];
  $('guide-status').textContent = descriptions[guideStep];
  $('guide-progress').textContent = guideStep === 4 ? '已完成' : `第 ${guideStep} / 3 步`;
  $('guide-done').textContent = guideStep === 4 ? '完成教程' : '退出教程';
  $('guide-add').hidden = !guideStep || guideStep === 4 || (guideStep === 3 && !window.codexManager);
  $('guide-add').lastChild.textContent = ['', '添加 API', '切换 API', '重启 Codex'][guideStep] || '';
  $('guide-cli-done').hidden = guideStep !== 3 || !!window.codexManager;
  for (const [i, node] of [...document.querySelectorAll('.guide-steps li')].entries()) {
    node.classList.toggle('guide-current', guideStep === i + 1);
    node.classList.toggle('guide-complete', guideStep > i + 1);
    if (guideStep === i + 1) node.setAttribute('aria-current', 'step'); else node.removeAttribute('aria-current');
  }
  document.querySelectorAll('.tutorial-target').forEach(n => n.classList.remove('tutorial-target'));
  let target;
  const editorActive = guideStep === 1 && $('editor').open && !editingId;
  $('quick-guide').classList.toggle('guide-in-editor', editorActive);
  $('editor-guide').hidden = !editorActive;
  $('profile-form').elements.key.required = editorActive;
  if (guideStep === 1) target = editorActive ? $('profile-form').querySelector('[type="submit"]') : $('add');
  if (guideStep === 2) target = [...document.querySelectorAll('.profile')].find(n => n.dataset.id === guideProfileId)?.querySelector('.switch-button');
  if (guideStep === 3 && window.codexManager) target = $('restart-codex');
  if (target) { target.classList.add('tutorial-target'); if (guideStep === 2) target.disabled = false; }
  icons();
  renderRestartReminder();
}
$('help').onclick = () => { if (guideStep) exitGuide(); else startGuide(); };
$('close-guide').onclick = $('guide-done').onclick = $('exit-editor-guide').onclick = exitGuide;
$('guide-add').onclick = () => {
  if (busy) return;
  if (guideStep === 1) openEditor();
  else if (guideStep === 2) [...document.querySelectorAll('.profile')].find(n => n.dataset.id === guideProfileId)?.querySelector('.switch-button')?.click();
  else if (guideStep === 3) $('restart-codex').click();
};
$('guide-cli-done').onclick = () => { guideStep = 4; renderGuide(); };
const token = document.querySelector('meta[name="manager-token"]').content;
const icons = () => lucide.createIcons();
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
const icon = name => { const e = el('i'); e.dataset.lucide = name; return e; };
function button(name, title, action, text, cls = 'icon') {
  const b = el('button', cls); b.type = 'button'; b.title = title; b.setAttribute('aria-label', title); b.append(icon(name));
  if (text) b.append(el('span', '', text)); b.onclick = action; return b;
}
async function api(route, data) {
  if (window.codexManager) {
    const result = await window.codexManager.request(route, { client, ...data });
    if (result.error) throw new Error(result.error);
    return result;
  }
  const response = await fetch('/api/' + route, { method: data === undefined ? 'GET' : 'POST',
    headers: { 'X-Manager-Token': token, 'Content-Type': 'application/json' }, body: data === undefined ? undefined : JSON.stringify(data) });
  const result = await response.json(); if (!response.ok) throw new Error(result.error || '操作失败'); return result;
}
function notice(text, error = false) {
  clearTimeout(noticeTimer);
  const hint = error ? errorHint(text) : '';
  $('notice').textContent = text + (hint ? ` ${hint}` : ''); $('notice').className = 'notice' + (error ? ' error' : ''); $('notice').hidden = false;
  if (!error) noticeTimer = setTimeout(() => { $('notice').hidden = true; }, 6000);
}
async function load() {
  const generation = ++loadGeneration;
  const requestedClient = client;
  const nextState = await api('state');
  if (requestedClient !== client || generation !== loadGeneration) return;
  state = nextState;
  const providerButton = $('open-global-provider');
  $('auto-repair-overview').hidden = !window.codexManager || !isCodex();
  if (providerButton) {
    providerButton.title = state.current.provider ? `当前入口：${state.current.provider}` : '切换全局入口';
    $('global-provider-overview').textContent = state.current.provider || '未配置';
  }
  if (!guideInitialized && isCodex() && restartNeeded) {
    // At startup the loaded revision can also retire a stale or legacy reminder.
    if (!restartChangedAt || state.current.connectionRevision === restartBaseline) setRestartNeeded(false);
    else await reconcileRestartReminder();
  }
  render(); if (!isAgy()) renderMetrics(state.monitor);
  if (isCodex() && !restartNeeded) rememberRestartBaseline(state.current.connectionRevision);
  if (!guideInitialized) {
    guideInitialized = true;
    let dismissed = false;
    try { dismissed = localStorage.getItem('quick-guide-dismissed') === '1'; } catch {}
    if (isCodex() && !state.profiles.length && !dismissed) startGuide();
  }
  renderGuide();
  window.dispatchEvent(new Event('manager-state'));
}
async function run(fn) {
  if (busy) return;
  busy = true; document.body.classList.add('busy');
  try { await fn(); await load(); } catch (e) { notice(e.message, true); }
  finally { busy = false; document.body.classList.remove('busy'); }
}
async function useOfficialAccount() {
  if (!isCodex() || busy) return false;
  let switched = false;
  await run(async () => {
    await api('switch-official', {});
    switched = true; markConnectionChange();
    notice('已切回官方入口。重启 Codex 后，使用 ChatGPT 登录。');
  });
  return switched;
}
$('use-official').onclick = useOfficialAccount;
$('retry-dsh-recovery').onclick = () => run(async () => { await api('retry-dsh-recovery', {}); notice('已完成恢复检查。'); });
$('client-switcher').hidden = !window.codexManager;
async function selectClient(next) {
  if (busy || next === client || document.querySelector('dialog[open]')) return;
  const previous = client;
  busy = true;
  try {
    if (guideStep) exitGuide();
    client = next; $('notice').hidden = true; $('delete-undo').hidden = true; undoDeleteToken = null;
    $('api-search').value = ''; favoritesOnly = false; $('favorites-only').setAttribute('aria-pressed', 'false');
    await load();
  } catch (e) { client = previous; if (state) render(); notice(e.message, true); }
  finally { busy = false; }
}
$('client-codex').onclick = () => selectClient('codex');
$('client-claude').onclick = () => selectClient('claude');
$('client-dsh').onclick = () => selectClient('dsh');
$('client-agy').onclick = () => selectClient('agy');
function metric(label, value, unit) {
  const d = el('div', 'metric'); d.append(el('span', '', label));
  const strong = el('strong', '', value); if (unit) strong.append(el('small', '', unit)); d.append(strong); return d;
}
function number(v) { return v == null ? '—' : new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 4 }).format(v); }
function renderUsage(p) {
  if (!p.hasKey || p.adapter === 'none') return document.createDocumentFragment();
  const row = el('div', 'usage'); const u = p.usage;
  if (u?.status === 'ok') {
    const metrics = el('div', 'usage-metrics');
    if (u.unlimited || u.remaining != null) metrics.append(metric(u.scope || '剩余', u.unlimited ? '无限额' : number(u.remaining), u.unlimited ? '' : u.unit));
    if (u.used != null) metrics.append(metric('累计使用', number(u.used), u.unit));
    if (u.today != null) metrics.append(metric('今日花费', number(u.today), u.unit));
    if (u.tokens != null) metrics.append(metric('今日 Token', number(u.tokens)));
    const windowNames = { daily: '日额度', weekly: '周额度', monthly: '月额度', '5h': '5h 额度', '1d': '日额度', '7d': '周额度' };
    for (const w of [...(u.windows || []), ...(u.subscription || [])]) metrics.append(metric(windowNames[w.name] || w.name, `${number(w.used)} / ${number(w.limit)}`, u.unit));
    row.append(metrics);
  } else row.append(el('span', 'usage-message' + (u?.status === 'error' ? ' error' : ''), u?.message || '未查询'));
  const right = el('div', 'usage-right');
  if (u?.checkedAt) right.append(el('span', 'usage-time', new Date(u.checkedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })));
  if (u?.checkedAt) right.title = '查询时间：' + new Date(u.checkedAt).toLocaleString('zh-CN');
  const refresh = button('refresh-cw', '刷新此 API 用量', () => refreshOne(p)); refresh.disabled = !p.hasKey || p.adapter === 'none'; right.append(refresh); row.append(right); return row;
}
const usageRefreshSelects = [];
let savingUsageInterval = false;
if (window.codexManager) {
  for (const host of document.querySelectorAll('[data-usage-refresh]')) {
    host.append($('usage-refresh-template').content.cloneNode(true));
    const select = host.querySelector('select');
    usageRefreshSelects.push(select);
    select.onchange = async () => {
      if (savingUsageInterval) return;
      const minutes = Number(select.value);
      savingUsageInterval = true;
      usageRefreshSelects.forEach(picker => { picker.disabled = true; picker.value = String(minutes); });
      try {
        const saved = await api('usage-refresh-interval', { minutes });
        if (state?.settings) state.settings.usageRefreshMinutes = saved.minutes;
        await load();
      } catch (error) { notice(error.message, true); }
      finally {
        savingUsageInterval = false;
        renderUsageRefreshInterval();
      }
    };
    host.hidden = false;
  }
}
function renderUsageRefreshInterval() {
  if (savingUsageInterval) return;
  for (const select of usageRefreshSelects) {
    select.closest('[data-usage-refresh]').hidden = isDsh();
    select.disabled = !state?.settings;
    select.value = String(state?.settings?.usageRefreshMinutes ?? 0);
  }
}
function render() {
  renderUsageRefreshInterval();
  updateMonitorPanel();
  document.body.dataset.client = client;
  $('client-codex').setAttribute('aria-pressed', String(isCodex()));
  $('client-claude').setAttribute('aria-pressed', String(isClaude()));
  $('client-dsh').setAttribute('aria-pressed', String(isDsh()));
  $('help').hidden = !isCodex();
  $('client-agy').setAttribute('aria-pressed', String(isAgy()));
  $('add').querySelector('span').textContent = isAgy() ? '添加账号' : '添加 API';
  $('settings').hidden = !state.settings;
  $('restart-codex').hidden = !window.codexManager || isDsh();
  if (isAgy()) {
    if (state.settings && !$('settings-dialog').open) window.managerTheme.apply(state.settings.theme, true);
    $('restart-codex').title = '打开 Antigravity · agy';
    $('restart-codex').setAttribute('aria-label', '打开 Antigravity · agy');
    $('restart-codex').replaceChildren(icon('terminal'));
    window.managerAgy?.render(state); renderRestartReminder(); icons(); return;
  }
  if ($('api-details').open) renderApiDetails();
  if (state.settings && !$('settings-dialog').open) window.managerTheme.apply(state.settings.theme, true);
  const active = state.profiles.find(p => p.active);
  $('current-name').textContent = isCodex() && state.current.official ? 'ChatGPT 官方账号' : active?.name || (state.current.url ? (isClaude() ? 'Claude Code 当前连接' : isDsh() ? 'DSH 当前连接' : 'Codex 当前连接') : '尚未配置');
  $('use-official').hidden = !isCodex() || !window.codexManager;
  $('use-official').disabled = !!state.current.official;
  $('use-official').querySelector('span').textContent = state.current.official ? '已选官方' : '官方账号';
  $('retry-dsh-recovery').hidden = !isDsh() || state.dshRecovery?.resolved !== false;
  document.querySelector('.current .eyebrow').textContent = isCodex() && state.current.official ? '当前账号' : '当前 API';
  $('refresh-all').hidden = isDsh();
  $('current-url').textContent = state.current.url || '';
  $('current-url').hidden = !state.current.url;
  $('current-model').textContent = state.current.model || '';
  $('current-model-summary').hidden = !state.current.model;
  $('count').textContent = state.profiles.length;
  $('restore').disabled = !state.canRestore;
  $('settings').hidden = !state.settings;
  $('restart-codex').hidden = !window.codexManager || isDsh();
  $('restart-codex').title = isClaude() ? '打开新的 Claude Code CLI' : '重启 Codex App';
  $('restart-codex').replaceChildren(icon(isClaude() ? 'terminal' : 'rotate-cw'));
  $('restart-codex').setAttribute('aria-label', $('restart-codex').title);
  renderRestartReminder();
  $('import-file').hidden = $('export-file').hidden = !window.codexManager;
  $('export-file').disabled = !state.profiles.length;
  $('import').title = `导入当前 ${isClaude() ? 'Claude Code' : isDsh() ? 'DSH' : 'Codex'} 配置`;
  $('import').setAttribute('aria-label', $('import').title);
  $('conflicts').hidden = !state.configError && !state.conflicts?.length;
  $('conflicts').textContent = state.configError || `环境变量可能覆盖连接：${(state.conflicts ?? []).join('、')}`;
  $('profiles').replaceChildren();
  const groups = new Map();
  const query = $('api-search').value.trim().toLocaleLowerCase();
  const visible = state.profiles.filter(p => (!favoritesOnly || p.favorite) && (!query || [p.name, p.url, p.model].some(value => String(value).toLocaleLowerCase().includes(query))))
    .sort((a, b) => Number(b.favorite === true) - Number(a.favorite === true));
  for (const p of visible) {
    const url = new URL(p.url).href.replace(/\/+$/, '');
    if (!groups.has(url)) {
      const section = el('section', 'profile-group'); section.setAttribute('aria-label', url);
      const heading = el('div', 'profile-group-heading');
      heading.append(icon('server'), el('h3', 'mono', url), el('span', 'profile-group-count'));
      const list = el('div', 'profile-group-list');
      section.append(heading, list); $('profiles').append(section);
      groups.set(url, { heading, list, count: 0 });
    }
    const group = groups.get(url);
    group.heading.lastChild.textContent = `${++group.count} 个 API`;
    const article = el('article', 'profile' + (p.active ? ' active' : '')); article.dataset.id = p.id;
    const info = el('div'); const title = el('div', 'profile-title');
    const heading = el('h3', '', p.name); title.append(heading);
    title.append(button('panel-top', '查看详情 ' + p.name, () => openApiDetails(p.id), '详情', 'profile-details-button'));
    if (!p.hasKey) title.append(el('span', 'badge empty', '未填写 Key'));
    info.append(title);
    const meta = el('div', 'profile-meta'); meta.append(el('span', '', p.model || '默认模型'), el('span', '', isClaude() ? (p.auth === 'api-key' ? 'x-api-key' : 'Bearer') : isDsh() ? 'DSH' : p.effort));
    info.append(meta);
    const actions = el('div', 'profile-actions');
    const needsSync = p.active && (state.current.needsLegacySync || state.current.needsProfileSync || state.current.needsProviderSync);
    const switcher = button(needsSync ? 'refresh-cw' : p.active ? 'check' : 'arrow-right-left', needsSync ? state.current.needsProviderSync ? '统一当前 API 的连接入口' : state.current.needsProfileSync ? '同步 API 配置' : '同步旧对话连接' : p.active ? '已配置为当前 API' : '切换到此 API', () => {
      if (!p.hasKey) { openEditor(p); return; }
      run(async () => {
        await api('switch', { id: p.id });
        if (isClaude()) { notice('已切换，请重新打开 Claude Code CLI。'); return; }
        if (isDsh()) { notice('配置已写入；若 DSH 未生效，请重新打开 DSH。'); return; }
        markConnectionChange();
        if (guideStep >= 2) guideStep = p.id === guideProfileId ? 3 : 2;
        notice('已切换，请重启 Codex。');
      });
    }, state.current.needsProviderSync && p.active ? '同步入口' : needsSync ? '同步' : p.active ? '当前' : '切换', 'switch-button' + (p.active && !needsSync ? '' : ' primary'));
    switcher.disabled = p.active && !needsSync;
    const test = button('plug-zap', '测试连接 ' + p.name, () => testProfile(p));
    test.disabled = !p.hasKey;
    test.hidden = !window.codexManager;
    const favorite = button('star', (p.favorite ? '取消收藏 ' : '收藏 ') + p.name, () => run(async () => { await api('favorite', { id: p.id, favorite: !p.favorite }); }), undefined, 'icon favorite-button' + (p.favorite ? ' selected' : ''));
    favorite.setAttribute('aria-pressed', String(p.favorite === true));
    actions.append(switcher, favorite, test, button('pencil', '编辑 ' + p.name, () => openEditor(p)), button('trash-2', '删除 ' + p.name, () => removeProfile(p)));
    article.append(info, actions, renderUsage(p)); group.list.append(article);
    if (p.connectionTest) {
      const t = p.connectionTest;
      const result = el('div', 'connection-result' + (t.status === 'error' ? ' failed' : ''));
      result.setAttribute('role', 'status');
      result.title = '测试时间：' + new Date(t.checkedAt).toLocaleString('zh-CN');
      result.append(icon(t.status === 'ok' ? 'circle-check' : 'circle-alert'), el('strong', '', t.message),
        el('span', '', `${t.httpStatus ? `HTTP ${t.httpStatus} · ` : ''}${milliseconds(t.durationMs)}`));
      if (t.status === 'error') result.append(el('p', '', t.hint));
      article.append(result);
    }
  }
  if (!visible.length) {
    const empty = el('div', 'empty-state');
    empty.append(icon('layers'), el('p', '', state.profiles.length ? '没有匹配的 API' : '暂无 API'));
    $('profiles').append(empty);
  }
  icons();
}
function milliseconds(value) { return value == null ? '—' : value < 1000 ? `${Math.round(value)} ms` : `${(value / 1000).toFixed(1)} s`; }
let detailsProfileId;
function openApiDetails(id) {
  detailsProfileId = id; renderApiDetails(); $('api-details').showModal(); icons();
}
function renderApiDetails() {
  const p = state?.profiles.find(p => p.id === detailsProfileId);
  if (!p) { $('api-details').close(); return; }
  $('api-details-title').textContent = p.name;
  const content = $('api-details-content'); content.replaceChildren();
  const intro = el('div', 'detail-intro');
  intro.append(el('span', 'detail-state' + (p.active ? ' selected' : ''), p.active ? '当前 API' : '备用 API'), el('span', 'detail-host', new URL(p.url).host));
  content.append(intro);
  const notes = el('details', 'detail-notes'); notes.append(el('summary', '', '数据说明'));
  const noteBody = el('div', 'detail-note-body'); notes.append(noteBody);
  const usage = section('用量概览'); const u = p.usage;
  const tiles = el('div', 'detail-tiles'); usage.append(tiles);
  function metric(name, value, explanation) {
    const tile = el('div', 'detail-tile'); tile.append(el('span', '', name), el('strong', '', value)); tiles.append(tile);
    if (explanation) noteBody.append(el('p', '', name + '：' + explanation));
  }
  function section(title) { const block = el('section', 'detail-section'); block.append(el('h3', '', title)); content.append(block); return block; }
  function row(block, name, value, explanation) {
    const item = el('div', 'detail-row'); const label = el('div'); label.append(el('strong', '', name));
    if (explanation) noteBody.append(el('p', '', name + '：' + explanation));
    item.append(label, el('span', 'detail-value', value)); block.append(item);
  }
  noteBody.append(el('p', '', '查询范围：来自上游；同一 Key 在其他电脑使用的消耗可能计入，但不能据此判断是谁使用。'));
  if (u?.status === 'ok') {
    if (u.granted != null) metric('赠送余额', number(u.granted) + ' ' + u.unit);
    if (u.toppedUp != null) metric('充值余额', number(u.toppedUp) + ' ' + u.unit);
    if (u.source) row(usage, '查询接口', ({ deepseek: 'DeepSeek', newapi: 'New API', sub2api: 'Sub2API' })[u.source] || '服务商');
    if (u.unlimited || u.remaining != null) metric('剩余额度', u.unlimited ? '无限额' : number(u.remaining) + ' ' + (u.unit || ''), '上游返回的可用余额或额度；不代表剩余并发。');
    if (u.used != null) metric('累计使用', number(u.used) + ' ' + (u.unit || ''), '累计范围由服务商定义，不能默认理解为今天或本月。');
    if (u.today != null) metric('今日花费', number(u.today) + ' ' + (u.unit || ''), '“今日”的日期边界由服务商决定。');
    if (u.tokens != null) metric('今日 Token', number(u.tokens), '服务商统计的文本计量单位，不等同于请求次数。');
    const names = { daily: '日额度', weekly: '周额度', monthly: '月额度', '5h': '5 小时额度', '1d': '日额度', '7d': '周额度' };
    for (const w of [...(u.windows || []), ...(u.subscription || [])]) row(usage, names[w.name] || w.name, number(w.used) + ' / ' + number(w.limit) + ' ' + (u.unit || ''), '已使用 / 上限；重置时间与统计规则由上游决定。');
    if (u.expiresAt) row(usage, '到期时间', new Date(u.expiresAt).toLocaleString('zh-CN'));
  } else {
    const empty = el('div', 'detail-usage-empty'); empty.append(icon('chart-no-axes-column'), el('strong', '', p.adapter === 'none' ? '未启用用量查询' : u?.message || '尚未查询'), el('p', '', p.adapter === 'none' ? '可在编辑 API 中设置查询方式' : '点击下方「刷新用量」获取最新数据')); usage.append(empty);
    noteBody.append(el('p', '', '未返回的数据不表示用量为零。'));
  }
  if (!tiles.childElementCount) tiles.remove();
  if (u?.scope) row(usage, '查询范围', u.scope);
  if (u?.checkedAt) row(usage, '最近更新', new Date(u.checkedAt).toLocaleString('zh-CN'), '这是最近一次查询结果，不是实时余额。');
  const config = section('连接配置');
  row(config, 'API 地址', p.url);
  row(config, '模型', p.model || '默认模型');
  const efforts = { minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '最高' };
  if (isClaude()) row(config, '认证方式', p.auth === 'api-key' ? 'x-api-key' : 'Bearer');
  else if (isDsh()) row(config, '认证方式', 'x-api-key');
  else row(config, '推理强度', efforts[p.effort] || p.effort, '影响模型思考深度；支持情况由服务商决定。');
  row(config, '密钥', p.hasKey ? '已保存' : '未填写', '查看或修改 Key，请点击编辑 API。');
  noteBody.append(el('p', '', '本机监控：只看到经过本工具的请求，其他电脑直接访问服务商的请求不可见。'), el('p', '', '其他人 / 全局并发：当前不支持。需要服务商提供账户级请求或并发接口及查询权限；现有用量接口没有这些数据。'));
  content.append(notes);
  $('details-refresh').disabled = busy || !p.hasKey || p.adapter === 'none';
}
$('close-api-details').onclick = () => $('api-details').close();
$('details-edit').onclick = () => { const p = state.profiles.find(p => p.id === detailsProfileId); $('api-details').close(); if (p) openEditor(p); };
$('details-refresh').onclick = async () => {
  const p = state.profiles.find(p => p.id === detailsProfileId); if (!p || busy) return;
  $('details-refresh').disabled = true;
  try { await refreshOne(p); } finally { if ($('api-details').open) renderApiDetails(); }
};
function renderMetrics(m) {
  if (!m) return;
  if (m.recoveryWarning) notice(m.recoveryWarning, true);
  if (expandedMonitor !== client) return;
  $('monitor-toggle').checked = m.enabled;
  $('monitor-toggle-label').textContent = m.enabled ? '已开启' : '未开启';
  $('monitor-toggle').disabled = monitorChanging;
  const hasData = m.enabled || m.active || m.success || m.failed;
  $('monitor-body').hidden = !hasData;
  $('monitor-stats').replaceChildren(
    metric('本机并发', hasData ? String(m.active) : '—'),
    metric('并发峰值', hasData ? String(m.peak) : '—'),
    metric('请求 / 分钟', hasData ? String(m.rpm) : '—'),
    metric('成功 / 失败', hasData ? `${m.success} / ${m.failed}` : '—'),
    metric('429 限流', hasData ? String(m.limited) : '—'),
    metric('平均首字节', milliseconds(m.firstByte)),
  );
  $('request-count').textContent = m.recent.length;
  $('request-rows').replaceChildren();
  for (const r of m.recent) {
    const tr = el('tr');
    tr.append(el('td', 'mono', new Date(r.startedAt).toLocaleTimeString('zh-CN')));
    const provider = el('td'); provider.append(el('span', '', r.provider), el('small', 'request-model', r.model)); tr.append(provider);
    const statusText = r.endedAt ? r.label === 'cancelled' ? '已取消' : `HTTP ${r.status}` : '进行中';
    const sourceNames = { upstream: '上游返回', transport: '上游连接失败', local: '本机转发失败' };
    tr.append(el('td', r.endedAt ? r.status < 300 ? 'request-ok' : 'request-error' : 'request-pending', statusText + (r.failureSource ? ` · ${sourceNames[r.failureSource] || ''}` : '')));
    tr.append(el('td', '', milliseconds(r.firstByte)), el('td', '', milliseconds(r.duration))); $('request-rows').append(tr);
  }
  if (!m.recent.length) { const tr = el('tr'); const td = el('td', 'usage-message', '暂无请求'); td.colSpan = 5; tr.append(td); $('request-rows').append(tr); }
}
async function openEditor(p) {
  const generation = ++editorGeneration; editorKeyChanged = false;
  resetModels();
  editingId = p?.id || null; const form = $('profile-form'); form.reset(); $('profile-options').open = false;
  $('editor-title').textContent = p ? '编辑 API' : '添加 API';
  for (const key of ['name', 'url', 'model', 'effort', 'adapter', 'auth']) if (p && p[key] !== undefined) form.elements[key].value = p[key];
  $('profile-auth').hidden = isCodex() || isDsh(); $('profile-effort').hidden = isClaude() || isDsh();
  $('profile-options').hidden = isDsh();
  form.elements.model.required = isCodex() || isDsh();
  if (!p && isClaude()) form.elements.model.value = '';
  if (!p && isDsh()) form.elements.model.value = '';
  form.elements.model.placeholder = isClaude() ? '留空使用 Claude Code 默认模型' : isDsh() ? 'deepseek-chat' : '';
  form.elements.url.placeholder = isClaude() ? 'https://example.com/anthropic' : isDsh() ? 'https://api.deepseek.com/anthropic' : 'https://example.com/v1';
  form.elements.key.type = 'password'; form.elements.key.value = ''; form.elements.key.placeholder = p?.hasKey ? '读取中...' : '填写 Key';
  const submit = form.querySelector('[type="submit"]');
  form.elements.key.disabled = $('toggle-key').disabled = submit.disabled = !!p?.hasKey;
  $('editor').showModal(); renderGuide(); icons();
  form.elements.model.dispatchEvent(new Event('input'));
  if (p?.hasKey) {
    try {
      const { result } = await api('read-key', { id: p.id });
      if (generation !== editorGeneration || !$('editor').open) return;
      form.elements.key.value = result.key;
      form.elements.key.placeholder = '留空保留原 Key';
      form.elements.key.disabled = $('toggle-key').disabled = submit.disabled = false;
    } catch (e) {
      if (generation !== editorGeneration || !$('editor').open) return;
      $('editor').close(); notice(e.message, true);
    }
  }
}
function resetModels() {
  if (isDsh()) api('cancel-models', {}).catch(() => {});
  modelQueryGeneration++;
  $('model-picker').hidden = true;
  $('model-list').replaceChildren(new Option('选择模型', ''));
  $('model-notice').hidden = true;
  $('query-models').disabled = false;
  $('query-models').textContent = '查询模型';
}
for (const field of ['url', 'key', 'auth']) $('profile-form').elements[field].addEventListener('input', resetModels);
$('query-models').onclick = async () => {
  const form = $('profile-form');
  if (form.elements.key.disabled) return;
  const generation = ++modelQueryGeneration, editor = editorGeneration;
  $('query-models').disabled = true; $('query-models').textContent = '查询中…';
  $('model-picker').hidden = true; $('model-notice').hidden = true;
  try {
    const { result } = await api('list-models', { id: editingId, auth: form.elements.auth.value, url: form.elements.url.value, key: editingId && !editorKeyChanged ? '' : form.elements.key.value });
    if (generation !== modelQueryGeneration || editor !== editorGeneration || !$('editor').open) return;
    $('model-list').replaceChildren(new Option('选择模型', ''), ...result.map(id => new Option(id, id)));
    if (result.includes(form.elements.model.value)) $('model-list').value = form.elements.model.value;
    $('model-picker').hidden = false;
    $('model-notice').textContent = `上游返回 ${result.length} 个模型`; $('model-notice').className = 'model-notice'; $('model-notice').hidden = false;
  } catch (error) {
    if (generation !== modelQueryGeneration || editor !== editorGeneration || !$('editor').open) return;
    $('model-notice').textContent = error.message; $('model-notice').className = 'model-notice error'; $('model-notice').hidden = false;
  } finally {
    if (generation === modelQueryGeneration && editor === editorGeneration) { $('query-models').disabled = false; $('query-models').textContent = '查询模型'; }
  }
};
$('model-list').onchange = event => {
  if (!event.target.value) return;
  const field = $('profile-form').elements.model;
  field.value = event.target.value;
  field.dispatchEvent(new Event('input'));
};
$('hide-to-tray').hidden = !window.codexManager;
$('hide-to-tray').onclick = async () => { try { await api('hide-to-tray', {}); } catch (e) { notice(e.message, true); } };
window.codexManager?.onTrayAction?.(async value => {
  if (value.action === 'vpn' || value.action === 'vpn-startup-failed') return;
  if (value.action === 'monitor-stopped') { markConnectionChange(); await load(); return; }
  if (busy || document.querySelector('dialog[open]')) { notice('请先完成当前操作，再使用托盘菜单。'); return; }
  if (value.action === 'restart') { await selectClient(value.client || 'codex'); $('restart-codex').click(); return; }
  if (value.action === 'switch') {
    try {
      await selectClient(value.client || 'codex');
      $('api-search').value = ''; favoritesOnly = false; $('favorites-only').setAttribute('aria-pressed', 'false');
      await load();
      const article = [...document.querySelectorAll('.profile')].find(node => node.dataset.id === value.id);
      const target = article?.querySelector('.switch-button');
      if (target && !target.disabled) target.click();
    } catch (error) { notice(error.message, true); }
  }
});
async function removeProfile(p) {
  if (p.active) { notice('请先切换到其他 API，再删除当前 API。', true); return; }
  $('delete-name').textContent = p.name; $('delete-dialog').showModal();
  $('delete-dialog').onclose = () => { if ($('delete-dialog').returnValue === 'delete') run(async () => {
    const { result } = await api('delete', { id: p.id });
    clearTimeout(undoDeleteTimer); undoDeleteToken = result.undoToken;
    $('delete-undo-text').textContent = '已删除 ' + p.name; $('delete-undo').hidden = false;
    undoDeleteTimer = setTimeout(() => { undoDeleteToken = null; $('delete-undo').hidden = true; }, Math.max(0, result.expiresAt - Date.now()));
  }); };
}
$('api-search').oninput = () => { if (state) render(); };
$('favorites-only').onclick = () => { if (!state) return; favoritesOnly = !favoritesOnly; $('favorites-only').setAttribute('aria-pressed', String(favoritesOnly)); render(); };
$('undo-delete').onclick = () => run(async () => {
  await api('undo-delete', { token: undoDeleteToken });
  clearTimeout(undoDeleteTimer); undoDeleteToken = null; $('delete-undo').hidden = true; notice('已恢复 API');
});
function refreshOne(p) {
  return run(async () => { notice(`查询 ${p.name}…`); const { result } = await api('refresh', { id: p.id }); notice(result.status === 'ok' ? '用量已更新' : `${p.name}：${result.message}`, result.status === 'error'); });
}
$('add').onclick = () => isAgy() ? window.managerAgy?.login() : openEditor();
async function requestCodexRestart() {
  if (restartPending) throw new Error('Codex 正在重启，请稍候。');
  restartPending = true;
  const b = $('restart-codex'), now = $('restart-now'); b.disabled = now.disabled = true;
  $('restart-later').disabled = $('close-restart-reminder').disabled = true;
  now.querySelector('span').textContent = '重启中…';
  $('restart-reminder').removeAttribute('data-message');
  $('restart-reminder').querySelector('p').textContent = '请在确认后等待 Codex 重新打开。';
  try {
    const result = await api('restart-codex', { client: 'codex' });
    if (!result.canceled) {
      const latest = await api('state', { client: 'codex' });
      result.needsAnotherRestart = !!result.connectionRevision && result.connectionRevision !== latest.current.connectionRevision;
      if (isCodex()) { state = latest; render(); }
      if (!result.needsAnotherRestart) setRestartNeeded(false);
    }
    return result;
  }
  catch (error) { $('restart-reminder').setAttribute('data-message', ''); $('restart-reminder').querySelector('p').textContent = error.message; throw error; }
  finally {
    restartPending = false;
    b.disabled = now.disabled = false;
    $('restart-later').disabled = $('close-restart-reminder').disabled = false;
    now.querySelector('span').textContent = '立即重启';
    if ($('restart-reminder').querySelector('p').textContent === '请在确认后等待 Codex 重新打开。')
      $('restart-reminder').querySelector('p').textContent = '重新加载配置，继续你的对话。';
  }
}
async function restartCodex() {
  if (restartPending) return;
  try {
    if (isAgy()) { await window.managerAgy?.open(); return; }
    if (isClaude()) { await api('open-claude-cli', {}); notice('已打开新的 Claude Code CLI。'); return; }
    const result = await requestCodexRestart();
    if (!result.canceled) {
      if (!result.needsAnotherRestart && guideStep === 3) { guideStep = 4; renderGuide(); }
      notice(result.needsAnotherRestart ? '重启期间 API 已变化，请再次重启以加载新配置。' : 'Codex 已重新打开。');
    }
  } catch (error) { notice(error.message, true); }
}
$('restart-codex').onclick = $('restart-now').onclick = restartCodex;
$('restart-later').onclick = $('close-restart-reminder').onclick = () => { restartDismissed = true; renderRestartReminder(); };
async function testProfile(p) {
  const stop = $('stop-test');
  if (!stop.hidden) return;
  stop.hidden = !window.codexManager;
  stop.onclick = () => api('cancel-test').catch(() => {});
  try {
    const response = await api('test-connection', { id: p.id });
    if (response.canceled) return;
    notice(p.name + ' · ' + testSummary(response.result), response.result.status === 'error');
    await load();
  } catch (e) { notice(e.message, true); }
  finally { stop.hidden = true; }
}
function testSummary(r) {
  return [r.httpStatus && 'HTTP ' + r.httpStatus, r.message, r.status === 'error' && r.hint,
    Number.isFinite(r.durationMs) && r.durationMs + ' ms'].filter(Boolean).join(' · ');
}
$('export-diagnostics').onclick = async () => {
  if (busy) return;
  const button = $('export-diagnostics'); button.disabled = true;
  try { const result = await api('export-diagnostics', {}); if (!result.canceled) settingsNotice('诊断信息已导出，可发给朋友协助排查。'); }
  catch (error) { settingsNotice(error.message, true); }
  finally { button.disabled = false; }
};
$('close-editor').onclick = $('cancel-editor').onclick = () => { $('profile-form').elements.key.value = ''; $('editor').close(); };
$('editor').addEventListener('close', () => { resetModels(); editorGeneration++; editorKeyChanged = false; $('profile-form').elements.key.value = ''; renderGuide(); });
$('profile-form').elements.key.addEventListener('input', () => { editorKeyChanged = true; });
$('toggle-key').onclick = () => { const input = $('profile-form').elements.key; input.type = input.type === 'password' ? 'text' : 'password'; };
$('profile-form').onsubmit = e => {
  e.preventDefault(); if (busy || e.target.querySelector('[type="submit"]').disabled) return;
  const data = Object.fromEntries(new FormData(e.target)); data.id = editingId;
  if (isDsh()) {
    const existing = state.profiles.find(p => p.id === editingId && p.model === data.model);
    if (existing) for (const field of ['contextWindow', 'maxTokens', 'inputModalities']) data[field] = existing[field];
  }
  if (editingId && !editorKeyChanged) data.key = '';
  run(async () => {
    const beforeIds = new Set(state.profiles.map(p => p.id));
    await api('save', data);
    if (guideStep === 1 && !data.id) {
      state = await api('state');
      const created = state.profiles.find(p => !beforeIds.has(p.id) && p.hasKey);
      if (created) { guideProfileId = created.id; guideStep = 2; }
    }
    $('profile-form').elements.key.value = ''; $('editor').close(); notice('已保存');
  });
};
function selectedUsage() { return [...document.querySelectorAll('#usage-list input:checked:not(:disabled)')].map(input => input.dataset.id); }
function updateUsageSelection() {
  const total = document.querySelectorAll('#usage-list input:not(:disabled)').length, selected = selectedUsage().length;
  $('usage-all').checked = !!total && selected === total;
  $('usage-all').indeterminate = selected > 0 && selected < total;
  $('usage-all').disabled = !total;
  $('usage-count').textContent = `已选 ${selected} / ${total}`;
  $('submit-usage').disabled = !selected;
}
$('refresh-all').onclick = () => {
  if (busy) return;
  let saved = isClaude() ? undefined : state.settings?.usageSelection;
  if (!state.settings || isClaude()) { try { saved = JSON.parse(localStorage.getItem(isClaude() ? 'claude-usage-selection' : 'usage-selection')); } catch {} }
  const selection = Array.isArray(saved) ? new Set(saved) : null;
  $('usage-list').replaceChildren();
  for (const p of state.profiles) {
    const row = el('label', 'transfer-row'), checkbox = el('input');
    checkbox.type = 'checkbox'; checkbox.dataset.id = p.id;
    checkbox.disabled = !p.hasKey || p.adapter === 'none';
    checkbox.checked = !checkbox.disabled && (!selection || selection.has(p.id));
    checkbox.onchange = updateUsageSelection;
    const info = el('div', 'transfer-info');
    info.append(el('strong', 'transfer-name', p.name), el('span', 'mono transfer-url', p.url));
    if (checkbox.disabled) info.append(el('span', 'transfer-key', !p.hasKey ? '未填写 Key' : '用量查询已关闭'));
    row.append(checkbox, info); $('usage-list').append(row);
  }
  updateUsageSelection(); $('usage-dialog').showModal(); icons();
};
$('close-usage').onclick = $('cancel-usage').onclick = () => $('usage-dialog').close();
$('usage-all').onchange = event => {
  for (const input of document.querySelectorAll('#usage-list input:not(:disabled)')) input.checked = event.target.checked;
  updateUsageSelection();
};
$('usage-clear').onclick = () => {
  for (const input of document.querySelectorAll('#usage-list input')) input.checked = false;
  updateUsageSelection();
};
$('usage-form').onsubmit = event => {
  event.preventDefault();
  if (busy) return;
  const ids = selectedUsage();
  const targets = state.profiles.filter(p => ids.includes(p.id) && p.hasKey && p.adapter !== 'none');
  if (!targets.length) return;
  run(async () => {
  $('refresh-all').disabled = true;
  $('submit-usage').disabled = true;
  try {
    if (state.settings && isCodex()) {
      const s = state.settings;
      await api('settings', { dataDir: s.dataDir, logging: s.logging, retentionDays: s.retentionDays, autoUpdates: s.autoUpdates, usageSelection: targets.map(p => p.id) });
    } else { try { localStorage.setItem(isClaude() ? 'claude-usage-selection' : 'usage-selection', JSON.stringify(targets.map(p => p.id))); } catch {} }
    $('usage-dialog').close();
    let errors = 0;
    for (const p of targets) { notice(`正在查询 ${p.name}…`); const { result } = await api('refresh', { id: p.id }); if (result.status === 'error') errors++; await load(); }
    notice(`已刷新 ${targets.length} 个 API${errors ? `，${errors} 个查询失败。` : '。'}`, !!errors);
  } finally { $('refresh-all').disabled = false; updateUsageSelection(); }
  });
};
$('import').onclick = () => run(async () => { await api('import', {}); notice('已导入'); });
$('restore').onclick = () => run(async () => {
  const wasPending = restartNeeded;
  await api('restore', {});
  if (isClaude()) { notice('已撤销，请重新打开 Claude Code CLI。'); return; }
  if (isDsh()) { notice('已撤销切换。'); return; }
  state = await api('state');
  const needsRestart = restartBaseline ? state.current.connectionRevision !== restartBaseline : !wasPending;
  setRestartNeeded(needsRestart);
  notice(needsRestart ? '已撤销，请重启 Codex。' : '已撤销切换。');
});
let monitorChanging = false;
$('monitor-toggle').onchange = async e => {
  const enabled = e.target.checked;
  if (busy || monitorChanging) {
    e.target.checked = !!state.monitor?.enabled;
    return;
  }
  monitorChanging = true;
  e.target.disabled = true;
  try { await run(async () => {
    const response = await api('monitor', { enabled });
    if (response.canceled) return;
    if (isClaude()) { notice(`监控已${enabled ? '开启' : '关闭'}，请重新打开 Claude Code CLI。`); return; }
    markConnectionChange();
    if (response.result?.restarted) { await load(); setRestartNeeded(false); }
    notice(enabled ? '监控已开启，请重启 Codex。' : response.result?.restarted ? '监控已关闭，Codex 已重新加载直连配置。'
      : response.result?.restartFailed ? '监控已关闭，但重启 Codex 失败，请手动重新打开。' : '监控已关闭，请重启 Codex；CLI 也需重新打开。', !!response.result?.restartFailed);
  }); } finally {
    monitorChanging = false;
    $('monitor-toggle').disabled = false;
    $('monitor-toggle').checked = !!state.monitor?.enabled;
  }
};
function settingsNotice(text, error = false) {
  $('settings-notice').textContent = text;
  $('settings-notice').className = 'notice' + (error ? ' error' : '');
  $('settings-notice').hidden = !text;
}
function renderSettings() {
  const s = state.settings;
  $('settings-tab-support').hidden = isAgy();
  $('data-path').value = s.dataDir; $('data-path').title = s.dataDir;
  $('logging-enabled').checked = s.logging;
  $('auto-updates').checked = s.autoUpdates !== false;
  if (s.rainbowUnlocked && !document.querySelector('#theme-select option[value="rainbow"]')) {
    const option = el('option', '', '彩虹 · 隐藏款'); option.value = 'rainbow'; $('theme-select').append(option);
  }
  $('theme-select').value = s.theme || 'light';
  $('startup-interface-row').hidden = !window.codexManager;
  $('startup-interface').value = s.startupInterfaceMode || 'remember';
  $('retention-days').value = s.retentionDays;
  $('retention-days').disabled = !s.logging;
  $('log-path').textContent = s.logDir;
  $('settings-path').textContent = s.settingsFile;
  $('codex-path').textContent = state.configDir;
  $('client-config-label').textContent = isAgy() ? 'Antigravity · agy 配置目录' : isClaude() ? 'Claude Code 配置目录' : isDsh() ? 'DSH 配置目录' : 'Codex 配置目录';
  $('codex-path').nextElementSibling.title = '打开' + $('client-config-label').textContent;
  $('cache-path').textContent = state.cacheDir;
  settingsNotice(s.warning || '', !!s.warning);
}
function selectSettingsTab(name, focus = false) {
  for (const tab of document.querySelectorAll('[data-settings-tab]')) {
    const selected = tab.dataset.settingsTab === name;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    $(tab.getAttribute('aria-controls')).hidden = !selected;
    if (selected && focus) tab.focus();
  }
  const vpnTab = name === 'vpn';
  $('settings-dialog').querySelector('.settings-content').scrollTop = 0;
  $('save-settings').hidden = vpnTab;
  $('cancel-settings').textContent = vpnTab ? '关闭' : '取消';
  $('settings-dialog').dispatchEvent(new CustomEvent('settings-tab-change', { detail: name }));
}
for (const tab of document.querySelectorAll('[data-settings-tab]')) {
  tab.onclick = () => selectSettingsTab(tab.dataset.settingsTab);
  tab.onkeydown = event => {
    const tabs = [...document.querySelectorAll('[data-settings-tab]:not([hidden])')];
    const index = tabs.indexOf(tab);
    const step = ['ArrowRight', 'ArrowDown'].includes(event.key) ? 1 : ['ArrowLeft', 'ArrowUp'].includes(event.key) ? -1 : 0;
    if (!step && !['Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const target = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + step + tabs.length) % tabs.length;
    selectSettingsTab(tabs[target].dataset.settingsTab, true);
  };
}
$('settings').onclick = async () => {
  if (busy || !state.settings) return;
  try {
    await load(); renderSettings(); selectSettingsTab('general'); $('storage-details').open = false;
    if (window.codexManager) {
      const login = await api('login-status');
      $('login-control').hidden = !login.enabled;
      $('login-status-text').textContent = login.remembered ? '已记住此电脑' : '下次启动需输入密码';
      $('forget-login').disabled = !login.remembered;
    }
    $('settings-dialog').showModal();
    $('settings-tab-general').focus();
    icons();
  } catch (e) { notice(e.message, true); }
};
$('forget-login').onclick = async () => {
  try {
    await api('forget-login');
    $('login-status-text').textContent = '下次启动需输入密码';
    $('forget-login').disabled = true;
  } catch (e) { settingsNotice(e.message, true); }
};
$('close-settings').onclick = $('cancel-settings').onclick = () => $('settings-dialog').close();
$('theme-select').onchange = () => window.managerTheme.apply($('theme-select').value);
$('unlock-theme').onclick = async () => {
  if (busy) return;
  const password = $('theme-password').value; $('theme-password').value = '';
  busy = true; $('unlock-theme').disabled = true;
  try {
    const s = state.settings;
    await api('settings', { dataDir: s.dataDir, logging: s.logging, retentionDays: s.retentionDays, autoUpdates: s.autoUpdates, unlockPassword: password });
    // Keep any unsaved edits in other settings controls intact.
    state = await api('state');
    if (!document.querySelector('#theme-select option[value="rainbow"]')) {
      const option = el('option', '', '彩虹 · 隐藏款'); option.value = 'rainbow'; $('theme-select').append(option);
    }
    $('theme-select').value = 'rainbow'; window.managerTheme.apply('rainbow');
    $('theme-unlock-status').textContent = '已解锁，保存后应用。';
  } catch (error) { $('theme-unlock-status').textContent = error.message; }
  finally { busy = false; $('unlock-theme').disabled = false; }
};
$('theme-password').onkeydown = event => { if (event.key === 'Enter') { event.preventDefault(); $('unlock-theme').click(); } };
$('settings-dialog').addEventListener('close', () => window.managerTheme.apply(state.settings?.theme, true));
for (const b of document.querySelectorAll('[data-open-dir]')) b.onclick = async () => {
  try { await api('open-directory', { kind: b.dataset.openDir }); } catch (e) { settingsNotice(e.message, true); }
};
$('clear-logs').onclick = async () => {
  try { const result = await api('clear-logs', {}); if (result.cleared) settingsNotice('日志已清空'); }
  catch (e) { settingsNotice(e.message, true); }
};
$('logging-enabled').onchange = () => { $('retention-days').disabled = !$('logging-enabled').checked; };
$('settings-form').onsubmit = async e => {
  e.preventDefault(); if (busy || $('save-settings').hidden) return;
  busy = true; $('settings-form').setAttribute('aria-busy', 'true');
  try {
    await api('settings', {
      dataDir: $('data-path').value, logging: $('logging-enabled').checked,
      retentionDays: Number($('retention-days').value), autoUpdates: $('auto-updates').checked,
      theme: $('theme-select').value, startupInterfaceMode: $('startup-interface').value,
    });
    await load(); renderSettings();
    window.managerTheme.apply(state.settings.theme, true);
    settingsNotice('已保存');
  } catch (e) { settingsNotice(e.message, true); }
  finally { busy = false; $('settings-form').removeAttribute('aria-busy'); }
};
function transferNotice(text) { $('transfer-notice').textContent = text; $('transfer-notice').hidden = !text; }
function selectedTransfer() { return [...document.querySelectorAll('#transfer-list input:checked')].map(input => input.dataset.id); }
function updateTransferSelection() {
  const total = $('transfer-list').children.length, selected = selectedTransfer().length;
  const selectable = document.querySelectorAll('#transfer-list input:not(:disabled)').length;
  $('transfer-all').checked = !!selectable && selected === selectable;
  $('transfer-all').indeterminate = selected > 0 && selected < selectable;
  $('transfer-count').textContent = `${selected} / ${total}`;
  $('submit-transfer').disabled = !selected;
  $('transfer-command').textContent = `${transferMode === 'import' ? '导入' : '导出'} ${selected}`;
  $('export-key-warning').hidden = transferMode !== 'export';
}
function openTransfer(mode, profiles, preview, client) {
  transferMode = mode; transferPreview = preview; transferClient = client;
  $('transfer-title').textContent = (mode === 'import' ? '导入 ' : '导出 ') + (client === 'claude' ? 'Claude API' : 'API');
  $('import-source').hidden = mode !== 'import';
  $('import-file-name').textContent = preview?.fileName || '';
  $('import-duplicates').hidden = mode !== 'import'; $('duplicate-mode').value = 'skip';
  $('transfer-list').replaceChildren(); transferNotice('');
  for (const p of profiles) {
    const row = el('label', 'transfer-row');
    const checkbox = el('input'); checkbox.type = 'checkbox'; checkbox.disabled = mode === 'export' && !p.hasKey; checkbox.checked = !checkbox.disabled; checkbox.dataset.id = mode === 'import' ? p.index : p.id;
    checkbox.onchange = updateTransferSelection;
    const info = el('span', 'transfer-info'), name = el('span', 'transfer-name'); name.append(el('strong', '', p.name));
    if (mode === 'import') {
      if (p.duplicate) name.append(el('span', 'badge empty', '重复'));
    }
    if (checkbox.disabled) name.append(el('span', 'badge empty', '未填写 Key'));
    info.append(name, el('span', 'mono transfer-url', p.url)); row.append(checkbox, info); $('transfer-list').append(row);
  }
  $('submit-transfer').replaceChildren(icon(mode === 'import' ? 'folder-input' : 'folder-output'), el('span', '', ''));
  $('submit-transfer').lastElementChild.id = 'transfer-command';
  updateTransferSelection();
  if (!$('transfer-dialog').open) $('transfer-dialog').showModal();
  icons();
}
async function chooseImport(target = client) {
  if (busy) return;
  busy = true;
  try {
    const result = await api('preview-import', { client: target });
    if (result.canceled) { if (transferMode === 'import' && $('transfer-dialog').open) $('transfer-dialog').close(); return; }
    openTransfer('import', result.preview.profiles, result.preview, target);
  } catch (e) {
    if ($('transfer-dialog').open) { transferPreview = null; $('submit-transfer').disabled = true; transferNotice(e.message); }
    else notice(e.message, true);
  } finally { busy = false; }
}
$('import-file').onclick = () => chooseImport();
$('choose-import-file').onclick = () => chooseImport(transferClient);
$('export-file').onclick = async () => {
  if (busy) return;
  try { await load(); if (state.profiles.length) openTransfer('export', state.profiles, null, client); }
  catch (e) { notice(e.message, true); }
};
$('close-transfer').onclick = $('cancel-transfer').onclick = () => { if (!busy) $('transfer-dialog').close(); };
$('transfer-dialog').addEventListener('cancel', event => { if (busy) event.preventDefault(); });
$('transfer-dialog').addEventListener('close', () => {
  transferPreview = null;
  if (window.codexManager) api('discard-import', { client: transferClient }).catch(() => {});
});
$('transfer-all').onchange = event => { for (const input of document.querySelectorAll('#transfer-list input:not(:disabled)')) input.checked = event.target.checked; updateTransferSelection(); };
$('transfer-form').onsubmit = async event => {
  event.preventDefault(); if (busy || !selectedTransfer().length) return;
  busy = true; $('transfer-form').setAttribute('aria-busy', 'true'); transferNotice('');
  try {
    const selected = selectedTransfer();
    const response = transferMode === 'export'
      ? await api('export-profiles', { client: transferClient, ids: selected })
      : await api('apply-import', { client: transferClient, token: transferPreview?.token, indices: selected.map(Number), duplicates: $('duplicate-mode').value });
    if (response.canceled) return;
    $('transfer-dialog').close();
    const result = response.result;
    const message = transferMode === 'export' ? `已导出 ${result.count} 个 API` : `已导入 ${result.added + result.updated} 个 API${result.skipped ? `，跳过 ${result.skipped} 个` : ''}`;
    await load(); notice(message);
  } catch (e) { transferNotice(e.message); }
  finally { busy = false; $('transfer-form').removeAttribute('aria-busy'); }
};
setInterval(async () => {
  if (metricsBusy || !state || document.hidden) return;
  metricsBusy = true;
  const requestedClient = client;
  try {
    if (refreshedUsage.has(requestedClient) && !busy && !document.hidden && !document.querySelector('dialog[open]')) {
      refreshedUsage.delete(requestedClient);
      try { await load(); }
      catch { refreshedUsage.add(requestedClient); }
    }
    if (requestedClient !== client || expandedMonitor !== client || document.body.dataset.interface === 'simple' ||
      busy || !state.monitor?.enabled) return;
    const metrics = await api('metrics');
    if (client === requestedClient && expandedMonitor === client && !busy && state.monitor?.enabled) {
      state.monitor = metrics;
      renderMetrics(metrics);
    }
  } catch {}
  finally { metricsBusy = false; }
}, 1000);
const reminderNodes = [$('update-banner'), $('restart-reminder')];
let reminderDialogs = [];
const reminderDock = el('div', 'reminder-dock');
reminderDock.setAttribute('aria-hidden', 'true');
let reminderDockParent;
const reminderHostObserver = new ResizeObserver(() => requestAnimationFrame(layoutFloatingReminders));
for (const node of reminderNodes) node.setAttribute('popover', 'manual');
function syncReminderLayers() {
  const parent = reminderDialogs.filter(dialog => dialog.matches(':modal')).at(-1) || document.body;
  for (const node of reminderNodes) {
    if ((node.hidden || node.parentElement !== parent) && node.matches(':popover-open')) node.hidePopover();
    // A popover outside a modal dialog remains inert even in the top layer.
    // Host it in the active dialog, then promote it above that dialog's backdrop.
    if (node.parentElement !== parent) parent.append(node);
    if (!node.hidden && !node.matches(':popover-open')) node.showPopover();
  }
}
const reminderDialogObserver = new MutationObserver(records => {
  for (const { target } of records) {
    reminderDialogs = reminderDialogs.filter(dialog => dialog !== target && dialog.matches(':modal'));
    if (target.matches(':modal')) reminderDialogs.push(target);
  }
  layoutFloatingReminders();
});
for (const dialog of document.querySelectorAll('dialog')) reminderDialogObserver.observe(dialog, { attributes: true, attributeFilter: ['open'] });
function layoutDialogReminders() {
  const visible = [$('restart-reminder'), $('update-banner')].filter(node => !node.hidden);
  const parent = visible[0]?.closest('dialog');
  if (parent !== reminderDockParent) {
    reminderDockParent?.classList.remove('has-reminder-dock');
    reminderHostObserver.disconnect(); reminderDock.remove(); reminderDockParent = parent;
    if (parent) { parent.classList.add('has-reminder-dock'); parent.append(reminderDock); reminderHostObserver.observe(parent); }
  }
  for (const node of reminderNodes) node.toggleAttribute('data-docked', !!parent);
  if (!parent) return;
  // Reserve real space inside the modal, while retaining the interactive top layer.
  // The cards can no longer cover the modal's footer or form controls.
  const width = reminderDock.getBoundingClientRect().width;
  for (const node of visible) node.style.setProperty('--reminder-dock-width', width + 'px');
  const heights = visible.map(node => node.offsetHeight);
  reminderDock.style.height = (heights.reduce((sum, height) => sum + height, 0) + (visible.length - 1) * 8) + 'px';
  const bounds = reminderDock.getBoundingClientRect(); let top = bounds.top;
  visible.forEach((node, index) => {
    node.style.setProperty('--reminder-dock-x', bounds.left + 'px');
    node.style.setProperty('--reminder-dock-y', top + 'px'); top += heights[index] + 8;
  });
}
function layoutFloatingReminders() {
  syncReminderLayers();
  layoutDialogReminders();
  const updateHeight = $('update-banner').hidden ? 0 : $('update-banner').offsetHeight;
  const restartHeight = $('restart-reminder').hidden ? 0 : $('restart-reminder').offsetHeight;
  document.body.classList.toggle('update-floating-open', updateHeight > 0);
  document.body.classList.toggle('notifications-open', updateHeight + restartHeight > 0);
  document.body.style.setProperty('--update-reminder-height', `${updateHeight}px`);
  document.body.style.setProperty('--notification-space', `${updateHeight + restartHeight + (updateHeight && restartHeight ? 12 : 0) + 48}px`);
}
window.addEventListener('resize', layoutFloatingReminders);
window.addEventListener('scroll', () => { if (reminderDockParent) layoutDialogReminders(); }, true);
function renderUpdate(s) {
  updateState = s;
  const updating = ['downloading', 'installing'].includes(s.phase);
  $('update-banner').hidden = !s.latestVersion || !['available', 'downloading', 'installing', 'error'].includes(s.phase)
    || (!updating && (updateDismissedVersion === s.latestVersion || guideStep > 0));
  $('update-title').textContent = `发现新版本 ${s.latestVersion || ''}`;
  const status = s.phase === 'downloading' ? `正在下载 ${s.progress}%` : s.phase === 'installing' ? '等待请求结束，更新并重新打开…'
    : s.phase === 'checking' ? '正在检查…' : s.phase === 'latest' ? '已是最新版本' : s.phase === 'error' ? s.message
    : s.latestVersion ? `可更新到 ${s.latestVersion}` : '检查 GitHub 发布版本';
  $('update-detail').textContent = updating || s.phase === 'error' ? status : '保留 API 配置与 Key。';
  $('update-version').textContent = `当前版本 ${s.currentVersion}`;
  $('update-status-text').textContent = status;
  $('install-update').disabled = updating || !s.canInstall;
  $('install-update').disabled ||= updateActionPending;
  $('install-update').querySelector('span').textContent = updating ? s.phase === 'downloading' ? `${s.progress}%` : '更新中' : '更新并重启';
  $('check-update').disabled = updating || s.phase === 'checking';
  $('update-later').disabled = $('close-update-reminder').disabled = updating;
  $('update-later').hidden = s.phase === 'downloading';
  $('cancel-update').hidden = s.phase !== 'downloading';
  $('cancel-update').disabled = updateCancelPending;
  $('cancel-update').textContent = updateCancelPending ? '正在取消…' : '取消下载';
  if (s.phase === 'available' && s.message) { $('update-detail').textContent = s.message; $('update-status-text').textContent = s.message; }
  layoutFloatingReminders();
}
function dismissUpdate() {
  if (!updateState || ['downloading', 'installing'].includes(updateState.phase)) return;
  updateDismissedVersion = updateState.latestVersion;
  try { localStorage.setItem('update-dismissed-version', updateDismissedVersion); } catch {}
  renderUpdate(updateState);
}
$('update-later').onclick = $('close-update-reminder').onclick = dismissUpdate;
new ResizeObserver(layoutFloatingReminders).observe($('update-banner'));
new ResizeObserver(layoutFloatingReminders).observe($('restart-reminder'));
$('check-update').onclick = async () => {
  if (!window.codexManager) return;
  updateDismissedVersion = null;
  try { localStorage.removeItem('update-dismissed-version'); } catch {}
  $('check-update').disabled = true;
  try { renderUpdate(await api('check-update')); } catch { $('update-status-text').textContent = '检查失败，请稍后重试。'; }
  finally { if (updateState) renderUpdate(updateState); }
};
$('install-update').onclick = async () => {
  if (updateActionPending || !updateState?.canInstall) return;
  updateActionPending = true; renderUpdate(updateState);
  try { const task = api('install-update', {}); pollUpdate(); await task; } catch (error) { $('update-detail').textContent = error.message; notice(error.message, true); }
  finally { updateActionPending = false; pollUpdate(); }
};
$('cancel-update').onclick = async () => {
  if (updateCancelPending || updateState?.phase !== 'downloading') return;
  updateCancelPending = true; renderUpdate(updateState);
  try { renderUpdate(await api('cancel-update', {})); }
  catch { $('update-detail').textContent = '暂时无法取消，请重试。'; }
  finally { updateCancelPending = false; if (updateState) renderUpdate(updateState); }
};
async function pollUpdate() {
  if (!window.codexManager || updatePollBusy || document.hidden) return;
  updatePollBusy = true;
  try {
    renderUpdate(await api('update-status'));
    if (!document.hidden && state && !guideStep && !document.querySelector('dialog[open]')) await pollUpdateCompletion();
  } catch {} finally { updatePollBusy = false; }
}
const updateCompleteToast = $('update-complete-toast');
let updateCompletionShown = false, updateCompletionTimer;
function hideUpdateCompletion() {
  clearTimeout(updateCompletionTimer);
  updateCompleteToast.hidden = true;
}
async function pollUpdateCompletion() {
  if (updateCompletionShown) return;
  const { notice: completion } = await api('update-completion-notice');
  if (!completion) return;
  updateCompletionShown = true;
  $('update-complete-title').textContent = '已更新至 ' + completion.version;
  $('update-complete-summary').textContent = completion.summary;
  updateCompleteToast.hidden = false;
  updateCompletionTimer = setTimeout(hideUpdateCompletion, 8000);
}
$('update-complete-details').onclick = async () => {
  try { await api('update-release-notes'); hideUpdateCompletion(); }
  catch (error) { notice(error.message, true); }
};
if (window.codexManager) {
  pollUpdate(); setInterval(pollUpdate, 1000);
  window.addEventListener('focus', reconcileRestartReminder);
  document.addEventListener('visibilitychange', reconcileRestartReminder);
  setInterval(reconcileRestartReminder, 5000);
}
else $('update-settings').hidden = true;
icons(); load().catch(e => notice(e.message, true));
