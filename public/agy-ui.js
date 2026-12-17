(() => {
  if (!window.codexManager) return;
  let working = false, polling = false, accountState, selectedId, editing, launching = false, canceling = false;
  let feedback = '', feedbackError = false;
  let feedbackTimer;
  let quotaWorking = false, quotaCanceling = false, listSignature = '';
  const request = (route, data) => api(route, { ...data, client: 'agy' });
  const text = (id, value) => { $(id).textContent = value; $(id).hidden = !value; };
  const percent = value => value == null ? '未提供' : new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 }).format(value * 100) + '%';
  const time = value => new Date(value).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const quotaWindows = new Map(Object.entries({
    '5h': '5 小时', pt5h: '5 小时', five_hour: '5 小时',
    daily: '每日', day: '每日', '24h': '24 小时',
    weekly: '每周', week: '每周', '7d': '7 天', monthly: '每月', month: '每月',
  }));
  const windowOrder = new Map([...new Set(quotaWindows.values())].map((label, index) => [label, index]));
  const quotaWindow = value => quotaWindows.get(String(value).toLowerCase()) || '';
  const groupLabels = new Map([['Gemini Models', 'Gemini'], ['Claude and GPT models', 'Claude / GPT']]);
  const bucketLabel = bucket => quotaWindow(bucket.window) || bucket.name;
  function quotaSummary(quota) {
    return (quota?.groups || []).filter(group => group.buckets.length).map(group => {
      const buckets = [...group.buckets].sort((a, b) =>
        (windowOrder.get(bucketLabel(a)) ?? windowOrder.size) - (windowOrder.get(bucketLabel(b)) ?? windowOrder.size));
      const values = buckets.map(bucket => bucketLabel(bucket) + ' ' + percent(bucket.remaining));
      return (groupLabels.get(group.name) || group.name) + ' · ' + values.join(' / ');
    });
  }
  function renderQuota(value) {
    const status = value.quotaState || {}, querying = quotaWorking || status.busy;
    $('agy-refresh-quota').disabled = querying || working || !!value.login?.canCancel || !status.canRefresh || value.installed === false;
    $('agy-cancel-quota').hidden = !querying; $('agy-cancel-quota').disabled = quotaCanceling;
    text('agy-quota-progress', querying ? status.phase === 'fetching' ? '查询中…' : '准备连接…' : '');
    text('agy-quota-error', status.error || '');
    const quota = value.currentQuota;
    $('agy-quota-updated').textContent = quota ? (quota.stale ? '待刷新 · ' : '更新于 ') + time(quota.checkedAt) : '当前账号 · 官方额度';
    const content = $('agy-quota-content');
    const signature = JSON.stringify(quota);
    if (content.dataset.signature === signature) return;
    content.dataset.signature = signature; content.replaceChildren();
    if (!quota?.groups?.length) {
      content.append(el('p', 'agy-quota-empty', quota ? '官方暂未提供额度明细' : value.hasCurrent ? '刷新查看剩余比例与恢复时间' : '登录后查看可用额度'));
      return;
    }
    for (const group of quota.groups) {
      const section = el('section', 'agy-quota-group'); section.append(el('h3', '', group.name));
      for (const bucket of group.buckets) {
        const row = el('div', 'agy-quota-bucket');
        row.dataset.level = bucket.remaining == null ? 'unknown' : bucket.remaining <= .1 ? 'low' : bucket.remaining <= .25 ? 'medium' : 'normal';
        row.dataset.stale = String(quota.stale);
        const heading = el('div', 'agy-quota-label'); heading.append(el('span', '', bucket.name), el('strong', '', percent(bucket.remaining)));
        const meter = el('div', 'agy-quota-meter');
        if (bucket.remaining != null) {
          meter.setAttribute('role', 'meter'); meter.setAttribute('aria-label', bucket.name + '剩余额度');
          meter.setAttribute('aria-valuemin', '0'); meter.setAttribute('aria-valuemax', '100'); meter.setAttribute('aria-valuenow', String(bucket.remaining * 100));
          const fill = el('span'); fill.style.width = String(bucket.remaining * 100) + '%'; meter.append(fill);
        } else meter.setAttribute('aria-label', bucket.name + '额度未提供');
        const period = quotaWindow(bucket.window);
        const reset = el('span', 'agy-quota-reset');
        reset.dataset.prefix = period ? period + ' · ' : '';
        if (bucket.remaining != null && bucket.remaining <= 0.1 && !quota.stale) reset.dataset.low = '1';
        if (bucket.resetAt) reset.dataset.reset = bucket.resetAt;
        row.append(heading, meter, reset); section.append(row);
      }
      content.append(section);
    }
    updateCountdowns();
  }
  function updateCountdowns() {
    for (const node of document.querySelectorAll('#agy-quota-content .agy-quota-reset')) {
      const at = node.dataset.reset;
      const minutes = Math.ceil((Date.parse(at) - Date.now()) / 60000);
      const hours = Math.floor(minutes / 60);
      const duration = hours >= 24 ? Math.floor(hours / 24) + ' 天 ' + hours % 24 + ' 小时'
        : [(hours ? hours + ' 小时' : ''), minutes % 60 ? minutes % 60 + ' 分钟' : ''].filter(Boolean).join(' ');
      const warning = node.dataset.low && (!at || minutes > 0) ? '余量不足 · ' : '';
      node.textContent = node.dataset.prefix + warning + (!at ? '恢复时间未提供' : minutes <= 0 ?
        '恢复时间已到，刷新确认' : duration + '后恢复');
      node.title = at ? time(at) : '';
    }
  }
  setInterval(() => { if (isAgy()) updateCountdowns(); }, 30000);
  function renderAccounts(value, locked) {
    const search = $('agy-search').value.trim().toLowerCase();
    const signature = JSON.stringify([value.accounts, locked, search]);
    if (listSignature === signature) return;
    listSignature = signature;
    const list = $('agy-accounts'); list.replaceChildren();
    const visible = value.accounts.filter(account => (account.name + ' ' + account.email).toLowerCase().includes(search));
    $('agy-no-match').hidden = !value.accounts.length || !!visible.length;
    for (const account of visible) {
      const row = el('article', 'agy-account'); row.dataset.id = account.id;
      row.classList.toggle('is-active', account.active);
      const avatar = el('span', 'agy-avatar', account.email.slice(0, 1).toUpperCase()); avatar.setAttribute('aria-hidden', 'true');
      const identity = el('div', 'agy-account-identity'), title = el('div', 'agy-account-title');
      title.append(el('strong', '', account.name));
      if (account.active) title.append(el('span', 'agy-active', '当前'));
      identity.append(title);
      if (account.name !== account.email) identity.append(el('span', 'agy-account-email', account.email));
      const summary = el('div', 'agy-account-quota');
      if (account.quota) {
        const groups = quotaSummary(account.quota);
        for (const group of groups) summary.append(el('span', '', group));
        if (!groups.length) summary.append(el('span', '', '官方未提供额度明细'));
        const stamp = el('span', 'agy-account-quota-time', '上次查询 ' + time(account.quota.checkedAt));
        if (account.quota.stale || !account.active) stamp.classList.add('is-stale');
        summary.append(stamp);
      } else summary.append(el('span', '', account.active ? '点击上方刷新额度' : '切换后可查询额度'));
      identity.append(summary);
      const controls = el('div', 'agy-account-actions');
      const use = button('arrow-right-left', '切换到 ' + account.name, () => perform('agy-switch', { id: account.id }, '已切换，打开新的 agy 即可使用'), account.active ? '使用中' : '切换', 'agy-switch');
      use.disabled = locked || account.active;
      const menu = el('details', 'agy-more'), toggle = el('summary');
      toggle.setAttribute('aria-label', account.name + '的更多操作'); toggle.title = '更多操作'; toggle.append(icon('ellipsis'));
      const items = el('div', 'agy-more-items');
      const rename = button('pencil', '重命名 ' + account.name, () => { menu.open = false; renameAccount(account); }, '重命名');
      const remove = button('trash-2', '移除 ' + account.name, () => { menu.open = false; removeAccount(account); }, '移除');
      rename.disabled = remove.disabled = locked;
      menu.append(toggle, items); items.append(rename, remove);
      menu.ontoggle = () => { if (menu.open) document.querySelectorAll('.agy-more[open]').forEach(other => { if (other !== menu) other.open = false; }); };
      controls.append(use, menu); row.append(avatar, identity, controls); list.append(row);
    }
  }
  function render(value) {
    if (!value?.accounts) return;
    accountState = value;
    const locked = working || quotaWorking || !!value.quotaState?.busy || !!value.login?.canCancel;
    $('agy-workspace').hidden = false;
    $('agy-current-email').textContent = value.currentEmail || '尚未登录';
    $('agy-current-note').textContent = value.currentEmail ? value.currentSaved ? 'Google 登录 · 已保存' : 'Google 登录 · 尚未保存' : '添加或保存一个 Google 账号';
    $('agy-open').disabled = locked || !value.hasCurrent || value.installed === false;
    $('agy-save-current').disabled = locked || !value.canSaveCurrent;
    $('agy-save-current').hidden = !value.hasCurrent || value.currentSaved;
    $('agy-undo').disabled = locked || !value.canRestore;
    $('agy-count').textContent = value.accounts.length;
    $('agy-empty').hidden = !!value.accounts.length;
    $('agy-install').hidden = value.installed !== false;
    const login = working && launching ? { message: '正在检查 VPN…', canCancel: true, phase: 'preparing' } : value.login || {};
    $('agy-login-status').hidden = !login.message;
    $('agy-login-status').dataset.phase = login.phase || 'idle';
    $('agy-login-message').textContent = login.message || '';
    $('agy-cancel-login').hidden = !login.canCancel;
    $('agy-cancel-login').disabled = canceling;
    $('agy-cancel-login').textContent = login.recovery ? '恢复原登录' : '取消';
    $('agy-add-empty').disabled = locked;
    $('add').disabled = locked;
    const message = feedback || value.configError || (value.conflicts?.length ? '检测到其他认证环境变量；从这里打开的终端会使用选定 Google 账号。' : '');
    text('agy-message', message);
    $('agy-message').classList.toggle('error', feedbackError || !!value.configError);
    renderQuota(value); renderAccounts(value, locked);
    renderSimple(value); icons();
  }
  function renderSimple(value) {
    if (!isAgy() || !value?.accounts) return;
    accountState = value;
    const select = $('simple-api'), accounts = value.accounts, active = accounts.find(item => item.active);
    const hasUnlisted = value.hasCurrent && !value.currentSaved;
    const prior = select.dataset.client === 'agy' ? select.value : selectedId;
    const optionsSignature = JSON.stringify([accounts.map(({ id, name, email }) => ({ id, name, email })), value.hasCurrent, value.currentEmail]);
    if (select.dataset.client !== 'agy' || select.dataset.agyOptions !== optionsSignature) {
      select.replaceChildren(...accounts.map(item => new Option(item.name === item.email ? item.email : item.name + ' · ' + item.email, item.id)));
      if (hasUnlisted) select.prepend(new Option('当前登录 · ' + value.currentEmail, 'current'));
      if (!accounts.length && !hasUnlisted) select.append(new Option('先添加一个 Google 账号', ''));
      select.dataset.agyOptions = optionsSignature;
    }
    select.value = accounts.some(item => item.id === prior) || (prior === 'current' && hasUnlisted) ? prior : active?.id || (hasUnlisted ? 'current' : accounts[0]?.id || '');
    select.dataset.client = 'agy'; select.setAttribute('aria-label', '选择 Google 账号');
    selectedId = select.value;
    $('simple-workspace').dataset.empty = accounts.length ? 'no' : 'yes';
    $('simple-connection').textContent = value.currentEmail || '尚未登录';
    $('simple-api-meta').textContent = 'Google 账号登录';
    const locked = working || quotaWorking || !!value.quotaState?.busy || !!value.login?.canCancel;
    select.disabled = locked;
    $('simple-start').disabled = locked || !selectedId || value.installed === false;
    $('simple-start').querySelector('span').textContent = working ? '处理中…' : '启动';
    $('simple-start').title = '使用此 Google 账号打开 agy';
    $('simple-add').disabled = locked;
    const selected = accounts.find(account => account.id === selectedId);
    const quota = selected?.active || selectedId === 'current' ? value.currentQuota : selected?.quota;
    $('simple-agy-quota').hidden = false;
    $('simple-agy-quota-text').textContent = (quota && (quota.stale || (selected && !selected.active)) ? '上次查询 · ' : '') +
      (quotaSummary(quota).join(' ｜ ') || (selected && !selected.active ? '切换后可查询额度' : '查看剩余额度'));
    $('simple-agy-quota-text').title = quota ? '上次查询 ' + time(quota.checkedAt) : '';
    $('simple-agy-refresh').disabled = locked || !(selected?.active || selectedId === 'current') || !value.quotaState?.canRefresh || value.installed === false;
    $('simple-agy-quota-cancel').hidden = !quotaWorking && !value.quotaState?.busy;
    $('simple-agy-quota-cancel').disabled = quotaCanceling;
    $('simple-agy-cancel').hidden = !value.login?.canCancel && !(working && launching);
    $('simple-agy-cancel').disabled = canceling;
    $('simple-agy-cancel').textContent = value.login?.recovery ? '恢复原登录' : '取消';
    const message = working && launching ? '正在检查 VPN…' : quotaWorking || value.quotaState?.busy ? '正在查询额度…' :
      feedback || value.login?.message || value.quotaState?.error || value.configError || (value.installed === false ? '请先安装 agy' : '');
    text('simple-feedback', message);
    $('simple-feedback').classList.toggle('is-error', feedbackError || !!value.configError || !!value.quotaState?.error);
  }
  async function perform(route, data, success = '') {
    if (working || busy || quotaWorking || accountState?.quotaState?.busy) return;
    clearTimeout(feedbackTimer);
    working = true; feedback = ''; feedbackError = false;
    launching = ['agy-login', 'open-agy-cli'].includes(route);
    if (accountState && isAgy()) render(accountState);
    let ok = false;
    try {
      const reply = await request(route, data);
      if (reply.canceled) return false;
      feedback = success; ok = true;
      if (success) feedbackTimer = setTimeout(() => { feedback = ''; if (isAgy() && accountState) render(accountState); }, 6000);
    } catch (error) { feedback = error.message; feedbackError = !/已取消/.test(error.message); }
    finally {
      working = false; launching = false;
      if (isAgy()) await load().catch(error => { notice(error.message, true); });
    }
    return ok;
  }
  function renameAccount(account) {
    editing = account; $('agy-name-input').value = account.name;
    $('agy-name-error').hidden = true; $('agy-name-dialog').showModal();
  }
  function removeAccount(account) {
    $('agy-remove-name').textContent = account.email;
    const dialog = $('agy-remove-dialog'); dialog.returnValue = '';
    dialog.showModal();
    dialog.onclose = () => { if (dialog.returnValue === 'remove') perform('agy-remove', { id: account.id }, '已从列表移除'); };
  }
  $('agy-name-form').onsubmit = async event => {
    event.preventDefault();
    if (working) return;
    working = true;
    const submit = event.target.querySelector('[type=submit]'); submit.disabled = true;
    try {
      await request('agy-rename', { id: editing.id, name: $('agy-name-input').value });
      $('agy-name-dialog').close(); if (isAgy()) await load();
    } catch (error) { text('agy-name-error', error.message); }
    finally { working = false; submit.disabled = false; if (accountState && isAgy()) render(accountState); }
  };
  $('agy-close-name').onclick = $('agy-cancel-name').onclick = () => $('agy-name-dialog').close();
  const login = () => perform('agy-login');
  $('agy-search').oninput = () => { if (accountState) renderAccounts(accountState, working || quotaWorking || !!accountState.quotaState?.busy || !!accountState.login?.canCancel); icons(); };
  document.addEventListener('click', event => { if (!event.target.closest('.agy-more')) document.querySelectorAll('.agy-more[open]').forEach(menu => { menu.open = false; }); });
  document.addEventListener('keydown', event => { if (event.key === 'Escape') document.querySelectorAll('.agy-more[open]').forEach(menu => { menu.open = false; menu.querySelector('summary').focus(); }); });
  $('agy-refresh-quota').onclick = $('simple-agy-refresh').onclick = async () => {
    if (quotaWorking || working || accountState?.quotaState?.busy) return;
    quotaWorking = true; if (accountState) render(accountState);
    try { await request('agy-refresh-quota'); }
    catch (error) { if (isAgy()) text('agy-quota-error', error.message); }
    finally { quotaWorking = false; if (isAgy()) await load().catch(error => notice(error.message, true)); }
  };
  $('agy-cancel-quota').onclick = $('simple-agy-quota-cancel').onclick = async () => {
    if (quotaCanceling) return;
    quotaCanceling = true; if (accountState && isAgy()) render(accountState);
    try { await request('agy-cancel-quota'); }
    catch (error) { if (isAgy()) text('agy-quota-error', error.message); }
    finally { quotaCanceling = false; if (isAgy()) await load().catch(error => notice(error.message, true)); }
  };
  $('agy-add-empty').onclick = login;
  $('agy-save-current').onclick = () => perform('agy-save-current', {}, '当前 Google 登录已保存');
  $('agy-open').onclick = () => perform('open-agy-cli', {}, '已打开 agy');
  $('agy-undo').onclick = () => perform('agy-restore', {}, '已撤销账号切换');
  $('agy-cancel-login').onclick = $('simple-agy-cancel').onclick = async () => {
    if (canceling) return;
    canceling = true;
    try {
      const reply = await request(accountState?.login?.recovery ? 'agy-recover' : 'agy-cancel-login', {});
      if (!reply.canceled) { feedback = '已恢复原登录'; feedbackError = false; }
    } catch (error) { feedback = error.message; feedbackError = true; }
    finally { canceling = false; if (isAgy()) await load(); }
  };
  $('agy-install-guide').onclick = () => request('agy-install-guide').catch(error => notice(error.message, true));
  window.managerAgy = { render, renderSimple, login, open: () => perform('open-agy-cli', {}, '已启动 agy'), async startSelected() {
    const account = accountState?.accounts.find(item => item.id === $('simple-api').value);
    if (!account) { if ($('simple-api').value === 'current') await perform('open-agy-cli', {}, '已启动 agy'); return; }
    if (!account.active && !await perform('agy-switch', { id: account.id })) return;
    await perform('open-agy-cli', {}, '已打开 agy');
  } };
  window.addEventListener('manager-state', () => {
    $('agy-workspace').hidden = !isAgy();
    $('simple-agy-quota').hidden = !isAgy();
    $('simple-agy-cancel').hidden = !isAgy() || !state?.login?.canCancel;
    if (isAgy()) render(state);
    else { $('add').disabled = false; }
  });
  window.codexManager.onTrayAction(async value => {
    if (value.action !== 'agy-switch') return;
    if (busy || working || document.querySelector('dialog[open]')) { notice('请先完成当前操作。'); return; }
    await selectClient('agy');
    await perform('agy-switch', { id: value.id }, '已切换 Google 账号');
  });
  setInterval(async () => {
    if (!isAgy() || working || busy || polling || document.querySelector('dialog[open]')) return;
    polling = true;
    try { await load(); } catch (error) { notice(error.message, true); }
    finally { polling = false; }
  }, 2500);
})();
