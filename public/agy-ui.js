(() => {
  if (!window.codexManager) return;
  let working = false, polling = false, accountState, selectedId, editing, launching = false, canceling = false;
  let feedback = '', feedbackError = false;
  let feedbackTimer;
  const request = (route, data) => api(route, { ...data, client: 'agy' });
  const text = (id, value) => { $(id).textContent = value; $(id).hidden = !value; };
  function render(value) {
    if (!value?.accounts) return;
    accountState = value;
    const locked = working || !!value.login?.canCancel;
    $('agy-workspace').hidden = false;
    $('agy-current-email').textContent = value.currentEmail || '尚未登录';
    $('agy-current-note').textContent = value.currentEmail && !value.currentSaved ? '当前登录尚未保存' : '自动连接专用代理后启动 agy';
    $('agy-open').disabled = locked || !value.hasCurrent || value.installed === false;
    $('agy-save-current').disabled = locked || !value.canSaveCurrent;
    $('agy-undo').disabled = locked || !value.canRestore;
    $('agy-count').textContent = value.accounts.length;
    $('agy-empty').hidden = !!value.accounts.length;
    $('agy-install').hidden = value.installed !== false;
    const login = working && launching ? { message: '正在准备 agy 专用代理…', canCancel: true, phase: 'preparing' } : value.login || {};
    $('agy-login-status').hidden = !login.message;
    $('agy-login-status').dataset.phase = login.phase || 'idle';
    $('agy-login-message').textContent = login.message || '';
    $('agy-cancel-login').hidden = !login.canCancel;
    $('agy-cancel-login').disabled = canceling;
    $('agy-cancel-login').textContent = login.recovery ? '恢复原登录' : '取消';
    $('agy-add-empty').disabled = working || !!login.canCancel;
    $('add').disabled = working || !!login.canCancel;
    const message = feedback || value.configError || (value.conflicts?.length ? '检测到其他认证环境变量；从这里打开的终端会使用选定 Google 账号。' : '');
    text('agy-message', message);
    $('agy-message').classList.toggle('error', feedbackError || !!value.configError);
    const list = $('agy-accounts'); list.replaceChildren();
    for (const account of value.accounts) {
      const row = el('article', 'agy-account'); row.dataset.id = account.id;
      row.classList.toggle('is-active', account.active);
      const avatar = el('span', 'agy-avatar', account.email.slice(0, 1).toUpperCase()); avatar.setAttribute('aria-hidden', 'true');
      const identity = el('div', 'agy-account-identity'), title = el('div', 'agy-account-title');
      title.append(el('strong', '', account.name));
      if (account.active) title.append(el('span', 'agy-active', '当前'));
      identity.append(title);
      if (account.name !== account.email) identity.append(el('span', 'agy-account-email', account.email));
      const controls = el('div', 'agy-account-actions');
      const use = button('arrow-right-left', '切换到 ' + account.name, () => perform('agy-switch', { id: account.id }, '已切换，打开新的 agy 即可使用'), account.active ? '已选用' : '切换', 'agy-switch');
      use.disabled = locked || account.active;
      const rename = button('pencil', '重命名 ' + account.name, () => renameAccount(account));
      const remove = button('trash-2', '移除 ' + account.name, () => removeAccount(account));
      rename.disabled = remove.disabled = locked;
      controls.append(use, rename, remove); row.append(avatar, identity, controls); list.append(row);
    }
    renderSimple(value); icons();
  }
  function renderSimple(value) {
    if (!isAgy() || !value?.accounts) return;
    accountState = value;
    const select = $('simple-api'), accounts = value.accounts, active = accounts.find(item => item.active);
    const prior = select.dataset.client === 'agy' ? select.value : selectedId;
    select.replaceChildren(...accounts.map(item => new Option(item.name === item.email ? item.email : item.name + ' · ' + item.email, item.id)));
    if (!accounts.length) select.append(new Option(value.hasCurrent ? '当前登录 · ' + value.currentEmail : '先添加一个 Google 账号', value.hasCurrent ? 'current' : ''));
    select.value = accounts.some(item => item.id === prior) ? prior : active?.id || accounts[0]?.id || (value.hasCurrent ? 'current' : '');
    select.dataset.client = 'agy'; select.setAttribute('aria-label', '选择 Google 账号');
    selectedId = select.value;
    $('simple-workspace').dataset.empty = accounts.length ? 'no' : 'yes';
    $('simple-connection').textContent = value.currentEmail || '尚未登录';
    $('simple-api-meta').textContent = 'Google 账号登录';
    select.disabled = working || !!value.login?.canCancel;
    $('simple-start').disabled = working || !!value.login?.canCancel || !selectedId || value.installed === false;
    $('simple-start').querySelector('span').textContent = working ? '处理中…' : '启动';
    $('simple-start').title = '使用此 Google 账号打开 agy';
    $('simple-add').disabled = working || !!value.login?.canCancel;
    $('simple-agy-cancel').hidden = !value.login?.canCancel && !(working && launching);
    $('simple-agy-cancel').disabled = canceling;
    $('simple-agy-cancel').textContent = value.login?.recovery ? '恢复原登录' : '取消';
    const message = working && launching ? '正在准备 agy 专用代理…' : feedback || value.login?.message || value.configError || (value.installed === false ? '请先安装 agy' : '');
    text('simple-feedback', message);
    $('simple-feedback').classList.toggle('is-error', feedbackError || !!value.configError);
  }
  async function perform(route, data, success = '') {
    if (working || busy) return;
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
