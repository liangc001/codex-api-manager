(() => {
  if (!window.codexManager) return;
  const panel = $('health-panel'), open = $('health-open'), summary = $('health-summary');
  const rows = $('health-rows'), fix = $('health-fix'), refresh = $('health-refresh');
  let plans = [], pending = false;
  open.hidden = false;
  const disable = value => {
    pending = value;
    for (const button of panel.querySelectorAll('button:not(#health-close)')) button.disabled = value;
  };
  async function test(item, text) {
    disable(true);
    const before = text.textContent;
    text.textContent = '检测中…';
    text.classList.remove('failed');
    try {
      if (item.latency) {
        await api('vpn-latency');
        await scan();
        return;
      }
      $('health-cancel').hidden = $('health-cancel').disabled = false;
      const { canceled, result } = await api('test-connection', { client: item.client, id: item.id });
      if (canceled) { text.textContent = before; return; }
      text.textContent = testSummary(result);
      text.classList.toggle('failed', result.status !== 'ok');
    } catch { text.textContent = '检测失败，请检查连接后重试'; text.classList.add('failed'); }
    finally { $('health-cancel').hidden = true; disable(false); }
  }
  async function scan(prefix = '') {
    disable(true);
    rows.replaceChildren();
    fix.hidden = true;
    summary.textContent = '正在检查本机配置…';
    try {
      const report = (await api('health-check')).rows;
      plans = report.filter(r => r.fix).map(({ fix, id, revision }) => ({ fix, id, revision }));
      const issues = report.filter(r => r.status === 'warn').length;
      summary.textContent = prefix + (issues ? issues + ' 项需关注' : '本机检查未发现异常') +
        (plans.length ? ' · ' + plans.length + ' 项可修复' : '');
      for (const item of report) {
        const line = el('div', 'health-line ' + item.status), icon = el('i');
        icon.dataset.lucide = { ok: 'circle-check', idle: 'circle-minus', warn: 'triangle-alert' }[item.status];
        const copy = el('div'), text = el('p', '', item.detail);
        copy.append(el('strong', '', item.name), text);
        line.append(icon, copy);
        if (item.client || item.latency) {
          const button = el('button', '', item.latency ? '测延迟' : '测连接');
          button.onclick = () => test(item, text);
          line.append(button);
        } else if (item.fix) line.append(el('span', '', '可修复'));
        rows.append(line);
      }
      fix.hidden = !plans.length;
      icons();
    } catch { summary.textContent = '检查未完成，请重试'; }
    finally { disable(false); }
  }
  fix.onclick = async () => {
    if (pending || !plans.length) return;
    disable(true);
    summary.textContent = '正在修复…';
    let message = '修复未完成 · ';
    try {
      const { done } = await api('health-repair', { fixes: plans });
      if (done.includes('sync')) setRestartNeeded(true);
      message = '已修复 ' + done.length + ' 项 · ';
      if (done.length) await load();
    } catch { /* Recheck even after a partial repair. */ }
    await scan(message);
  };
  open.onclick = () => { panel.showModal(); if (!pending) scan(); };
  refresh.onclick = () => scan();
  $('health-close').onclick = () => panel.close();
  $('health-cancel').onclick = () => api('cancel-test').catch(() => {});
  panel.onclose = () => { if (!$('health-cancel').hidden) $('health-cancel').click(); };
  const history = $('history-panel'), picker = $('history-client'), message = $('history-status');
  const labels = { api:'切换 API', official:'切换官方账号', undo:'撤销切换', provider:'切换 Provider', history:'恢复配置' };
  async function listHistory() {
    const selected = picker.value;
    const container = $('history-rows');
    container.replaceChildren();
    message.textContent = '读取中…';
    try {
      const { rows } = await api('history-list', { client: selected });
      if (picker.value !== selected) return;
      message.textContent = rows.length ? '最近 30 天 · 恢复到操作前' : '暂无恢复点';
      for (const item of rows) {
        const line = el('div','health-line'), copy = el('div'), restore = el('button','','恢复');
        copy.append(el('strong','',labels[item.kind] || '配置变更'), el('p','',new Date(item.time).toLocaleString()));
        restore.onclick = async () => {
          picker.disabled = true;
          for (const b of container.querySelectorAll('button')) b.disabled = true;
          try {
            const result = await api('history-restore',{ client: selected, id:item.id });
            if (result.canceled) return;
            if (selected === 'codex') setRestartNeeded(true);
            await load(); await listHistory(); await scan();
            message.textContent = '配置已恢复，请重新打开对应客户端。';
          } catch (e) { message.textContent = e.message; }
          finally { picker.disabled = false; for (const b of container.querySelectorAll('button')) b.disabled = false; }
        };
        line.append(copy, restore); container.append(line);
      }
    } catch { message.textContent = '无法读取配置历史'; }
  }
  $('history-open').onclick = () => { picker.value = isAgy() ? 'codex' : client; history.showModal(); listHistory(); };
  $('history-close').onclick = () => history.close();
  picker.onchange = listHistory;
})();
