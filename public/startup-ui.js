(() => {
  if (!window.codexManager) return;
  const control = $('startup-control'), input = $('vpn-startup'), status = $('startup-status');
  const connect = $('startup-connect-vpn');
  let saved, pending = false;
  control.hidden = false;
  function render(error = '') {
    input.checked = saved?.enabled === true;
    input.disabled = pending || !saved?.supported || !!saved?.error;
    connect.checked = saved?.connectVpn !== false;
    connect.disabled = pending || !saved?.supported || !saved?.enabled || !!saved?.error;
    status.textContent = error || (pending ? '正在保存…' : saved?.error || (!saved?.supported
      ? '请从便携 EXE 打开后设置' : saved.blocked ? '已被 Windows 禁用，重新勾选可开启'
        : saved.enabled ? saved.notice || '已开启，开机后在托盘运行' : '未开启'));
    status.classList.toggle('is-error', !!error || !!saved?.error);
    $('startup-retry').hidden = !error && !saved?.error;
    $('startup-retry').disabled = pending;
  }
  async function refresh() {
    if (pending) return;
    pending = true; input.disabled = connect.disabled = true;
    try { saved = await api('startup-settings'); pending = false; render(); }
    catch { pending = false; saved = { ...saved, error: '无法读取开机启动设置' }; render(); }
  }
  input.onchange = async () => {
    if (pending) return;
    const value = input.checked;
    pending = true; input.disabled = connect.disabled = true; status.textContent = '正在保存…';
    try { saved = await api('startup-set', { value }); pending = false; render(); }
    catch (error) { pending = false; render(error.message); }
  };
  connect.onchange = async () => {
    if (pending) return;
    const value = connect.checked; pending = true; input.disabled = connect.disabled = true; status.textContent = '正在保存…';
    try { saved = await api('startup-connect-vpn', { value }); pending = false; render(); }
    catch (error) { pending = false; render(error.message); }
  };
  $('startup-retry').onclick = refresh;
  $('settings-dialog').addEventListener('settings-tab-change', event => { if (event.detail === 'general') refresh(); });
  window.addEventListener('focus', refresh);
  refresh();
})();
