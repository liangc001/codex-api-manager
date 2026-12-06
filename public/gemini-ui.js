(() => {
  if (!window.codexManager) return;
  let working = false, polling = false, accountState, selectedId, editing;
  let feedback = '', feedbackError = false;
  let feedbackTimer;
  const request = (route, data) => api(route, { ...data, client: 'gemini' });
  const text = (id, value) => { $(id).textContent = value; $(id).hidden = !value; };
  function render(value) {
    if (!value?.accounts) return;
    accountState = value;
    $('gemini-workspace').hidden = false;
    $('gemini-current-email').textContent = value.currentEmail || '尚未登录';
    $('gemini-current-note').textContent = value.currentEmail && !value.currentSaved ? '当前登录尚未保存' : '切换后打开新的 Gemini CLI';
    $('gemini-open').disabled = working || !value.currentSaved || value.installed === false;
    $('gemini-save-current').disabled = working || !value.canSaveCurrent;
    $('gemini-undo').disabled = working || !value.canRestore;
    $('gemini-count').textContent = value.accounts.length;
    $('gemini-empty').hidden = !!value.accounts.length;
    $('gemini-install').hidden = value.installed !== false;
    const login = value.login || {};
    $('gemini-login-status').hidden = !login.message;
    $('gemini-login-status').dataset.phase = login.phase || 'idle';
    $('gemini-login-message').textContent = login.message || '';
    $('gemini-cancel-login').hidden = !login.canCancel;
    $('gemini-cancel-login').disabled = working;
    $('gemini-add-empty').disabled = working || !!login.canCancel;
    $('add').disabled = working || !!login.canCancel;
    const message = feedback || value.configError || (value.conflicts?.length ? '检测到其他认证环境变量；从这里打开的终端会使用选定 Google 账号。' : '');
    text('gemini-message', message);
    $('gemini-message').classList.toggle('error', feedbackError || !!value.configError);
    const list = $('gemini-accounts'); list.replaceChildren();
    for (const account of value.accounts) {
      const row = el('article', 'gemini-account'); row.dataset.id = account.id;
      row.classList.toggle('is-active', account.active);
      const avatar = el('span', 'gemini-avatar', account.email.slice(0, 1).toUpperCase()); avatar.setAttribute('aria-hidden', 'true');
      const identity = el('div', 'gemini-account-identity'), title = el('div', 'gemini-account-title');
      title.append(el('strong', '', account.name));
      if (account.active) title.append(el('span', 'gemini-active', '当前'));
      identity.append(title);
      if (account.name !== account.email) identity.append(el('span', 'gemini-account-email', account.email));
      const controls = el('div', 'gemini-account-actions');
      const use = button('arrow-right-left', '切换到 ' + account.name, () => perform('gemini-switch', { id: account.id }, '已切换，打开新的 Gemini CLI 即可使用'), account.active ? '已选用' : '切换', 'gemini-switch');
      use.disabled = working || account.active;
      const rename = button('pencil', '重命名 ' + account.name, () => renameAccount(account));
      const remove = button('trash-2', '移除 ' + account.name, () => removeAccount(account));
      rename.disabled = remove.disabled = working;
      controls.append(use, rename, remove); row.append(avatar, identity, controls); list.append(row);
    }
    renderSimple(value); icons();
  }
  function renderSimple(value) {
    if (!isGemini() || !value?.accounts) return;
    accountState = value;
    const select = $('simple-api'), accounts = value.accounts, active = accounts.find(item => item.active);
    const prior = select.dataset.client === 'gemini' ? select.value : selectedId;
    select.replaceChildren(...accounts.map(item => new Option(item.name === item.email ? item.email : item.name + ' · ' + item.email, item.id)));
    if (!accounts.length) select.append(new Option('先添加一个 Google 账号', ''));
    select.value = accounts.some(item => item.id === prior) ? prior : active?.id || accounts[0]?.id || '';
    select.dataset.client = 'gemini'; select.setAttribute('aria-label', '选择 Google 账号');
    selectedId = select.value;
    $('simple-workspace').dataset.empty = accounts.length ? 'no' : 'yes';
    $('simple-connection').textContent = value.currentEmail || '尚未登录';
    $('simple-api-meta').textContent = 'Google 账号登录';
    select.disabled = working;
    $('simple-start').disabled = working || !selectedId || value.installed === false;
    $('simple-start').querySelector('span').textContent = working ? '处理中…' : '启动';
    $('simple-start').title = '使用此 Google 账号打开 Gemini CLI';
    $('simple-add').disabled = working || !!value.login?.canCancel;
    $('simple-gemini-cancel').hidden = !value.login?.canCancel;
    $('simple-gemini-cancel').disabled = working;
    const message = feedback || value.login?.message || value.configError || (value.installed === false ? '请先安装 Gemini CLI' : '');
    text('simple-feedback', message);
    $('simple-feedback').classList.toggle('is-error', feedbackError || !!value.configError);
  }
  async function perform(route, data, success = '') {
    if (working || busy) return;
    clearTimeout(feedbackTimer);
    working = true; feedback = ''; feedbackError = false;
    if (accountState && isGemini()) render(accountState);
    let ok = false;
    try {
      await request(route, data);
      feedback = success; ok = true;
      if (success) feedbackTimer = setTimeout(() => { feedback = ''; if (isGemini() && accountState) render(accountState); }, 6000);
    } catch (error) { feedback = error.message; feedbackError = true; }
    finally {
      working = false;
      if (isGemini()) await load().catch(error => { notice(error.message, true); });
    }
    return ok;
  }
  function renameAccount(account) {
    editing = account; $('gemini-name-input').value = account.name;
    $('gemini-name-error').hidden = true; $('gemini-name-dialog').showModal();
  }
  function removeAccount(account) {
    $('gemini-remove-name').textContent = account.email;
    const dialog = $('gemini-remove-dialog'); dialog.returnValue = '';
    dialog.showModal();
    dialog.onclose = () => { if (dialog.returnValue === 'remove') perform('gemini-remove', { id: account.id }, '已从列表移除'); };
  }
  $('gemini-name-form').onsubmit = async event => {
    event.preventDefault();
    if (working) return;
    working = true;
    const submit = event.target.querySelector('[type=submit]'); submit.disabled = true;
    try {
      await request('gemini-rename', { id: editing.id, name: $('gemini-name-input').value });
      $('gemini-name-dialog').close(); if (isGemini()) await load();
    } catch (error) { text('gemini-name-error', error.message); }
    finally { working = false; submit.disabled = false; if (accountState && isGemini()) render(accountState); }
  };
  $('gemini-close-name').onclick = $('gemini-cancel-name').onclick = () => $('gemini-name-dialog').close();
  const login = () => perform('gemini-login');
  $('gemini-add-empty').onclick = login;
  $('gemini-save-current').onclick = () => perform('gemini-save-current', {}, '当前 Google 登录已保存');
  $('gemini-open').onclick = () => perform('open-gemini-cli', {}, '已打开 Gemini CLI');
  $('gemini-undo').onclick = () => perform('gemini-restore', {}, '已撤销账号切换');
  $('gemini-cancel-login').onclick = $('simple-gemini-cancel').onclick = () => perform('gemini-cancel-login', {}, '已取消添加；登录终端可自行关闭');
  $('gemini-install-guide').onclick = () => request('gemini-install-guide').catch(error => notice(error.message, true));
  window.managerGemini = { render, renderSimple, login, async startSelected() {
    const account = accountState?.accounts.find(item => item.id === $('simple-api').value);
    if (!account) return;
    if (!account.active && !await perform('gemini-switch', { id: account.id })) return;
    await perform('open-gemini-cli', {}, '已打开 Gemini CLI');
  } };
  window.addEventListener('manager-state', () => {
    $('gemini-workspace').hidden = !isGemini();
    $('simple-gemini-cancel').hidden = !isGemini() || !state?.login?.canCancel;
    if (isGemini()) render(state);
    else { $('add').disabled = false; }
  });
  window.codexManager.onTrayAction(async value => {
    if (value.action !== 'gemini-switch') return;
    if (busy || working || document.querySelector('dialog[open]')) { notice('请先完成当前操作。'); return; }
    await selectClient('gemini');
    await perform('gemini-switch', { id: value.id }, '已切换 Google 账号');
  });
  setInterval(async () => {
    if (!isGemini() || working || busy || polling || document.querySelector('dialog[open]')) return;
    polling = true;
    try { await load(); } catch (error) { notice(error.message, true); }
    finally { polling = false; }
  }, 2500);
})();
