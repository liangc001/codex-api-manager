(() => {
  if (!window.codexManager) { $('interface-toggle').hidden = true; return; }
  let mode = 'full', selection = {}, installation, checking = false, setupPending = false, actionPending = false, changeModePending = false;
  function applyMode(value) {
    mode = value === 'simple' ? 'simple' : 'full';
    document.body.dataset.interface = mode;
    $('simple-workspace').querySelector('.simple-main').hidden = mode !== 'simple';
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
    const input = $('simple-api');
    const prior = selection[client], active = state.profiles.find(p => p.active);
    input.replaceChildren(...state.profiles.map(p => new Option(p.name + (!p.hasKey ? ' · 未填写 Key' : ''), p.id)));
    if (!state.profiles.length) input.append(new Option('先添加一个 API', ''));
    input.value = state.profiles.some(p => p.id === prior) ? prior : active?.id || state.profiles[0]?.id || '';
    selection[client] = input.value;
    const selected = state.profiles.find(p => p.id === input.value);
    $('simple-connection').textContent = active ? (!isClaude() && restartNeeded ? '待重启 · ' : '当前 · ') + active.name : '尚未切换';
    $('simple-connection').title = active?.name || '';
    $('simple-api-meta').textContent = selected ? new URL(selected.url).hostname + (selected.model ? ' · ' + selected.model : '') : '添加服务商地址和 Key 后即可使用';
    $('simple-start').disabled = actionPending || !selected?.hasKey || (!isClaude() && installation?.installed === false);
    $('simple-start').querySelector('span').textContent = actionPending ? '正在处理…' : isClaude() ? '切换并打开 Claude Code' : '切换并重启 Codex';
    $('simple-api').disabled = actionPending;
    $('simple-add').disabled = actionPending;
    $('codex-setup').hidden = isClaude();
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
    if (busy || changeModePending || actionPending) { notice('请等待当前操作完成。'); return; }
    if (document.querySelector('dialog[open]')) return;
    const next = mode === 'simple' ? 'full' : 'simple'; changeModePending = true; $('interface-toggle').disabled = true;
    try {
      await api('interface-mode', { mode: next });
      applyMode(next); feedback(''); await load();
    } catch (error) { notice(error.message, true); }
    finally { changeModePending = false; $('interface-toggle').disabled = false; render(); }
  };
  $('simple-api').onchange = () => { selection[client] = $('simple-api').value; feedback(''); render(); };
  $('simple-add').onclick = () => $('add').click();
  $('simple-start').onclick = async () => {
    if (busy || actionPending) return;
    const id = $('simple-api').value, selectedClient = client;
    if (!state.profiles.some(p => p.id === id && p.hasKey)) return;
    actionPending = true; render(); feedback('正在切换…');
    $('notice').hidden = true;
    await run(async () => {
      try {
        await api('switch', { id });
        if (selectedClient === 'codex') markConnectionChange();
        await load();
        if (selectedClient === 'claude') {
          await api('open-claude-cli', {}); feedback('已打开新的 Claude Code');
        } else {
          feedback('请确认重启 Codex…');
          const result = await api('restart-codex', {});
          if (result.canceled) feedback('API 已切换，稍后重启 Codex 即可');
          else { setRestartNeeded(false); feedback('已切换，Codex 已重新打开'); }
        }
      } catch (error) { feedback(error.message, true); throw error; }
    });
    actionPending = false; render();
  };
  window.addEventListener('manager-state', render);
  window.addEventListener('focus', () => checkInstallation(true));
  setInterval(() => { if (installation && ['downloading', 'verifying', 'launching', 'awaiting'].includes(installation.phase)) checkInstallation(true); }, 3500);
  render(); checkInstallation();
})();
