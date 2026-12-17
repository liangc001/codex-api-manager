(() => {
  if (!window.codexManager) { $('interface-toggle').hidden = true; return; }
  let mode = 'full', selection = {}, activeSelection = {}, installation, checking = false, setupPending = false, actionPending = false, changeModePending = false;
  function applyMode(value) {
    mode = value === 'simple' ? 'simple' : 'full';
    document.body.dataset.interface = mode;
    $('simple-workspace').querySelector('.simple-main').hidden = mode !== 'simple';
    $('simple-network').hidden = mode !== 'simple';
    $('interface-toggle').querySelector('span').textContent = mode === 'simple' ? '完整版' : '简洁版';
    $('interface-toggle').title = mode === 'simple' ? '切换到完整版' : '切换到简洁版';
    $('interface-toggle').setAttribute('aria-label', $('interface-toggle').title);
    if (mode === 'simple' && guideStep) exitGuide();
  }
  function feedback(text, error = false) {
    $('simple-feedback').textContent = text; $('simple-feedback').hidden = !text;
    $('simple-feedback').classList.toggle('is-error', error);
  }
  function render() {
    if (!state) return;
    if (!changeModePending) applyMode(state.settings?.interfaceMode);
    if (isAgy()) {
      $('simple-api').labels[0].textContent = 'Google 账号';
      $('simple-client').value = client; $('codex-setup').hidden = true;
      $('simple-add').querySelector('span').textContent = '添加账号';
      $('simple-add').setAttribute('aria-label', '添加 Google 账号');
      $('open-links').querySelector('span').textContent = mode === 'simple' ? '常用网站' : '全部链接';
      window.managerAgy?.renderSimple(state); return;
    }
    $('simple-add').querySelector('span').textContent = '添加 API';
    $('simple-api').labels[0].textContent = '使用哪个 API';
    $('simple-add').setAttribute('aria-label', '添加 API');
    $('simple-api').setAttribute('aria-label', '选择 API');
    const input = $('simple-api');
    input.dataset.client = client;
    const active = state.profiles.find(p => p.active);
    const currentId = isCodex() && state.current.official ? '@official' : active?.id;
    const prior = currentId && activeSelection[client] !== currentId ? currentId : selection[client];
    activeSelection[client] = currentId;
    input.replaceChildren(...state.profiles.map(p => new Option(p.name + (!p.hasKey ? ' · 未填写 Key' : ''), p.id)));
    if (isCodex()) input.prepend(new Option('ChatGPT 官方账号', '@official'));
    if (!state.profiles.length && !isCodex()) input.append(new Option('先添加一个 API', ''));
    input.value = state.profiles.some(p => p.id === prior) || isCodex() && prior === '@official' ? prior : currentId || state.profiles[0]?.id || (isCodex() ? '@official' : '');
    selection[client] = input.value;
    const selected = state.profiles.find(p => p.id === input.value);
    $('simple-client').value = client;
    $('simple-workspace').dataset.empty = state.profiles.length ? 'no' : 'yes';
    $('simple-connection').textContent = state.current.official && isCodex() ? 'ChatGPT 官方账号' : active ? (!isClaude() && !isDsh() && restartNeeded ? '待重启 · ' : '当前 · ') + active.name : '尚未切换';
    $('simple-connection').title = active?.name || '';
    const officialSelected = isCodex() && input.value === '@official';
    $('simple-api-meta').textContent = officialSelected ? '使用 ChatGPT 账号登录 Codex' : selected ? new URL(selected.url).hostname + (selected.model ? ' · ' + selected.model : '') : '添加服务商地址和 Key 后即可使用';
    $('simple-start').disabled = actionPending || (!officialSelected && !selected?.hasKey) || (!isClaude() && !isDsh() && installation?.installed === false);
    $('simple-start').querySelector('span').textContent = actionPending ? '启动中…' : '启动';
    $('simple-start').title = isClaude() ? '切换 API 并打开 Claude Code' : isDsh() ? '切换 API' : '切换 API 并重新打开 Codex';
    $('simple-api').disabled = actionPending;
    $('simple-add').disabled = actionPending;
    $('codex-setup').hidden = isClaude() || isDsh() || (mode === 'simple' && (!installation || installation.installed === true));
    const slot = mode === 'full' && installation?.installed ? $('client-switcher') : $('simple-workspace');
    if ($('codex-setup').parentElement !== slot) slot.append($('codex-setup'));
    $('simple-client').disabled = actionPending;
    $('open-links').querySelector('span').textContent = mode === 'simple' ? '常用网站' : '全部链接';
    window.lucide?.createIcons();
  }
  function renderInstallation(value) {
    installation = value;
    const installing = ['downloading', 'verifying', 'launching'].includes(value.phase);
    const waiting = value.phase === 'awaiting';
    $('codex-install-status').textContent = checking ? '正在检测…' : value.installed === true
      ? '已安装' + (value.version && mode === 'full' ? ' · ' + value.version : '') : value.phase === 'downloading'
      ? '下载中' + (value.progress ? ' · ' + value.progress + '%' : '') : value.message || '尚未安装';
    $('codex-setup').dataset.ready = value.installed === true ? 'yes' : 'no';
    $('install-codex').hidden = value.installed === true || value.installed === null;
    $('install-codex').disabled = installing || waiting || setupPending;
    $('install-codex').querySelector('span').textContent = waiting ? '等待安装完成' : installing ? '安装准备中…' : '一键安装';
    $('detect-codex').disabled = checking || installing || setupPending;
    $('codex-official-page').hidden = value.phase !== 'error';
    render();
  }
  async function checkInstallation(force = false) {
    if (checking) return;
    checking = true;
    if (installation) renderInstallation(installation);
    try {
      const result = await api('codex-installation', { refresh: force });
      checking = false; renderInstallation(result);
    } catch {
      checking = false; renderInstallation({ installed: null, phase: 'error', message: '检测失败，请重试' });
    }
  }
  $('detect-codex').onclick = () => checkInstallation(true);
  $('install-codex').onclick = async () => {
    if (setupPending) return;
    setupPending = true; if (installation) renderInstallation(installation);
    try { renderInstallation(await api('install-codex', {})); }
    catch (error) { renderInstallation({ installed: false, phase: 'error', message: error.message }); }
    finally { setupPending = false; if (installation) renderInstallation(installation); }
  };
  $('codex-official-page').onclick = () => api('codex-official-page', {}).catch(error => notice(error.message, true));
  $('interface-toggle').onclick = async () => {
    if (busy || changeModePending) { notice('请等待当前操作完成。'); return; }
    if (document.querySelector('dialog[open]')) return;
    const next = mode === 'simple' ? 'full' : 'simple'; changeModePending = true; $('interface-toggle').disabled = true;
    try {
      await api('interface-mode', { mode: next });
      applyMode(next); feedback(''); await load();
    } catch (error) { notice(error.message, true); }
    finally { changeModePending = false; $('interface-toggle').disabled = false; render(); }
  };
  $('simple-api').onchange = () => { selection[client] = $('simple-api').value; feedback(''); render(); };
  $('simple-client').onchange = async () => { await selectClient($('simple-client').value); render(); };
  $('simple-add').onclick = () => $('add').click();
  $('simple-start').onclick = async () => {
    if (busy || actionPending) return;
    if (isAgy()) { await window.managerAgy?.startSelected(); return; }
    const id = $('simple-api').value, selectedClient = client;
    if (!state.profiles.some(p => p.id === id && p.hasKey) && !(isCodex() && id === '@official')) return;
    actionPending = true; render(); feedback('正在切换…');
    $('notice').hidden = true;
    let switched = false;
    await run(async () => {
      try { await api(id === '@official' ? 'switch-official' : 'switch', { id }); if (selectedClient === 'codex') markConnectionChange(); switched = true; }
      catch (error) { feedback(error.message, true); }
    });
    if (switched) {
      try {
        if (selectedClient === 'claude') {
          await api('open-claude-cli', {}); feedback('已打开新的 Claude Code');
        } else if (selectedClient === 'dsh') {
          feedback('配置已写入；未生效时请重开 DSH');
        } else {
          feedback('请确认重启 Codex…');
          const result = await requestCodexRestart();
          if (result.canceled) feedback('API 已切换，稍后重启 Codex 即可');
          else feedback(result.needsAnotherRestart ? 'API 已变化，请再次重启 Codex' : '已切换，Codex 已重新打开');
        }
      } catch (error) { feedback(error.message, true); }
    }
    actionPending = false; render();
  };
  let networkState;
  function renderNetwork(value) {
    networkState = value;
    $('simple-network-status').textContent = value.error ? '连接异常' : value.busy ? '连接中…' : value.connected ? '已连接' : '未连接';
    $('simple-network-status').title = value.error || '';
    $('simple-network').dataset.connected = String(value.connected && !value.error);
    $('simple-network-toggle').checked = value.connected || value.busy && value.canCancel;
    $('simple-network-toggle').disabled = !value.configured || value.busy || value.unavailable;
    $('simple-network-toggle').closest('label').hidden = !value.configured;
    $('simple-network-retry').hidden = value.configured && !value.unavailable;
    $('simple-network-retry').disabled = value.busy;
    $('simple-network-cancel').hidden = !value.canCancel;
    if (value.error && mode === 'simple') feedback(value.error, true);
  }
  window.addEventListener('vpn-state', event => renderNetwork(event.detail));
  $('simple-network-toggle').onchange = async () => {
    if (!networkState || networkState.busy) return;
    $('simple-network-toggle').disabled = true;
    feedback('');
    await window.managerVpn?.toggle();
  };
  $('simple-network-retry').onclick = () => window.managerVpn?.retry();
  $('simple-network-cancel').onclick = () => $('vpn-cancel-connect').click();
  window.addEventListener('manager-state', render);
  const dialogs = new MutationObserver(() => {
    api('window-dialog', { open: !!document.querySelector('dialog[open]') }).catch(() => {});
  });
  for (const dialog of document.querySelectorAll('dialog')) dialogs.observe(dialog, { attributes: true, attributeFilter: ['open'] });
  window.addEventListener('focus', () => checkInstallation(true));
  setInterval(() => { if (installation && ['downloading', 'verifying', 'launching', 'awaiting'].includes(installation.phase)) checkInstallation(true); }, 3500);
  render(); checkInstallation();
})();
