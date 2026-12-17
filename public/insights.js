(() => {
  if (!window.codexManager) return;
  const dialog = $('history-dialog'), result = $('history-result');
  const picker = $('stats-client'), period = $('history-period');
  let rows, revision = 0, exportRows = [];
  const exportButton = $('stats-export');
  exportButton.onclick = async () => {
    const status = $('stats-status');
    try {
      const reply = await api('export-usage', { rows: exportRows });
      if (!reply.canceled && dialog.open) status.textContent = ['已导出每日明细', status.dataset.warning].filter(Boolean).join(' · ');
    } catch (e) { status.textContent = e.message; }
  };
  let byModel = false;
  for (const id of ['stats-daily', 'stats-models']) $(id).onclick = () => {
    byModel = id === 'stats-models';
    $('stats-daily').setAttribute('aria-pressed', String(!byModel));
    $('stats-models').setAttribute('aria-pressed', String(byModel));
    render();
  };
  const format = n => n.toLocaleString('en-US');
  const money = n => n == null ? '—' : '$' + n.toFixed(2);
  function render() {
    if (!rows) return;
    const now = new Date();
    const dates = Array.from({ length: Number(period.value) }, (_, i) => {
      const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
      const key = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, '0')).join('-');
      const day = rows.filter(r => r.date === key);
      return { date: key, tokens: day.reduce((n, r) => n + r.tokens, 0),
        cost: day.some(r => r.cost == null && r.tokens) ? null : day.reduce((n, r) => n + r.cost, 0),
        models: day.flatMap(r => r.models || [{ name: '未分类', tokens: r.tokens }]) };
    });
    exportRows = rows.filter(r => dates.some(d => d.date === r.date))
      .map(({ date, tokens, cost, client }) => ({ date, tokens, cost, client }));
    const peak = Math.max(...dates.map(d => d.tokens));
    exportButton.disabled = !peak;
    if (!peak) { result.textContent = '这段时间没有本机用量记录'; return; }
    const totals = el('div', 'history-totals');
    const cost = dates.some(d => d.cost == null && d.tokens) ? null : dates.reduce((sum, d) => sum + d.cost, 0);
    for (const [name, value] of [['今日 Token', format(dates[0].tokens)], ['周期 Token', format(dates.reduce((sum, d) => sum + d.tokens, 0))], ['预估费用', money(cost)]]) {
      const item = el('div');
      item.append(el('small', '', name), el('strong', '', value));
      totals.append(item);
    }
    const list = el('div', 'history-days');
    const breakdown = el('div', 'stats-clients');
    if (picker.value === 'all') {
      for (const [id, label] of Object.entries(labels)) {
        const selected = exportRows.filter(r => r.client === id);
        if (selected.length) breakdown.append(el('span', '', label + ' · ' + format(selected.reduce((n, r) => n + r.tokens, 0))));
      }
    }
    breakdown.hidden = !breakdown.childElementCount;
    result.replaceChildren(totals, breakdown, list);
    if (byModel) {
      list.classList.add('stats-ranking');
      const sums = new Map();
      for (const day of dates) {
        for (const item of day.models || [{ name: '未分类', tokens: day.tokens }]) {
          if (item.tokens) sums.set(item.name, (sums.get(item.name) || 0) + item.tokens);
        }
      }
      const total = dates.reduce((sum, day) => sum + day.tokens, 0);
      for (const [name, tokens] of [...sums].sort((a, b) => b[1] - a[1])) {
        const line = el('div'), bar = el('progress');
        bar.max = total;
        bar.value = tokens;
        bar.setAttribute('aria-label', name);
        line.append(el('span', '', name), el('span', '', format(tokens)), el('span', '', (100 * tokens / total).toFixed(1) + '%'), bar);
        list.append(line);
      }
      return;
    }
    for (const d of dates) {
      const line = el('div'), bar = el('progress');
      bar.max = peak;
      bar.value = d.tokens;
      bar.setAttribute('aria-label', d.date + ' Token');
      line.append(el('span', '', d.date.slice(5)), bar, el('span', '', format(d.tokens)), el('span', '', d.tokens ? money(d.cost) : '—'));
      list.append(line);
    }
  }
  const cache = new Map();
  const stamp = date => '更新于 ' + date.toLocaleTimeString('zh-CN', { hour12: false });
  async function load(force = false) {
    const current = ++revision;
    const id = picker.value, now = new Date(), saved = cache.get(id);
    const sameDay = saved && saved.at.toDateString() === now.toDateString();
    const status = $('stats-status');
    delete status.dataset.warning;
    exportButton.disabled = true;
    rows = sameDay ? saved.rows : null;
    if (rows) render();
    else result.textContent = '正在统计本机记录…';
    if (!force && sameDay && now >= saved.at && now - saved.at < 60000) {
      status.textContent = stamp(saved.at);
      $('history-refresh').disabled = false;
      return;
    }
    status.textContent = rows ? '正在刷新…' : '';
    $('history-refresh').disabled = true;
    try {
      const ids = id === 'all' ? Object.keys(labels) : [id];
      const reports = await Promise.allSettled(ids.map(client => api('local-history', { client })));
      if (current !== revision) return;
      const failed = ids.filter((_, i) => reports[i].status === 'rejected');
      if (failed.length === ids.length) throw reports[0].reason;
      rows = reports.flatMap((report, i) => report.status === 'fulfilled'
        ? report.value.result.map(row => ({ ...row, client: ids[i] })) : []);
      if (!failed.length) cache.set(id, { at: now, rows });
      else cache.delete(id);
      if (failed.length) status.dataset.warning = '统计未包含 ' + failed.map(id => labels[id]).join('、');
      status.textContent = status.dataset.warning || stamp(now);
      render();
    } catch (e) {
      if (current !== revision) return;
      if (rows) status.textContent = status.dataset.warning = '刷新失败 · ' + stamp(saved.at);
      else result.textContent = e.message;
    } finally {
      if (current === revision) $('history-refresh').disabled = false;
    }
  }
  $('stats-open').hidden = false;
  $('stats-open').onclick = () => {
    picker.value = isClaude() ? 'claude' : isDsh() ? 'dsh' : 'codex';
    dialog.showModal();
    load();
  };
  picker.onchange = () => load();
  $('history-refresh').onclick = () => load(true);
  period.onchange = render;
  dialog.onclose = () => { revision++; rows = null; result.replaceChildren(); };

  const labels = { codex: 'Codex', claude: 'Claude Code', dsh: 'DSH' };
  let inventory;
  function showSkills() {
    if (!inventory) return;
    const filter = $('skills-client').value, query = $('skills-search').value.trim().toLowerCase();
    const list = $('skills-list');
    list.replaceChildren();
    const groups = new Map();
    for (const skill of inventory.skills) {
      const key = skill.name.toLowerCase();
      if (!key.includes(query) || ($('skills-diff').checked && skill.comparison !== 'different')) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(skill);
    }
    const visible = [...groups.values()].filter(group => !filter || group.some(s => s.client === filter))
      .sort(([a], [b]) => a.name.localeCompare(b.name, 'zh-CN'));
    const missing = inventory.unavailable.map(id => labels[id]);
    $('skills-status').textContent = '用户技能目录 · ' + visible.length + ' 项' + (missing.length ? ' · 无法读取 ' + missing.join('、') : '');
    if (!visible.length) list.append(el('small', '', $('skills-diff').checked ? '没有匹配的说明差异' : '未找到匹配的技能'));
    const comparisons = { different: '说明不同', same: '说明一致', unknown: '未能对比' };
    for (const group of visible) {
      const row = el('div'), heading = el('div'), actions = el('div', 'skill-actions');
      const { name, comparison } = group[0];
      heading.append(el('strong', '', name));
      if (comparison) heading.append(el('small', comparison, comparisons[comparison]));
      for (const skill of group) {
        const open = el('button', '', labels[skill.client]);
        open.type = 'button';
        open.title = '打开 ' + labels[skill.client] + ' 技能目录';
        open.setAttribute('aria-label', open.title + ' ' + skill.name);
        open.prepend(icon('folder-open'));
        open.onclick = () => api('open-skill', { name: skill.name, client: skill.client }).catch(e => { $('skills-status').textContent = e.message; });
        actions.append(open);
        const targets = Object.keys(labels).filter(id => !inventory.unavailable.includes(id) && !group.some(s => s.client === id));
        if (targets.length) {
          const select = el('select');
          select.setAttribute('aria-label', '复制 ' + skill.name + ' 自 ' + labels[skill.client]);
          select.append(new Option('复制到…', ''), ...targets.map(id => new Option(labels[id], id)));
          select.onchange = async () => {
            const target = select.value;
            if (!target) return;
            select.disabled = true;
            try {
              const reply = await api('copy-skill', { name: skill.name, client: skill.client, target });
              if (!reply.canceled) await scan();
            } catch (e) { $('skills-status').textContent = e.message; }
            finally { select.value = ''; select.disabled = false; }
          };
          actions.append(select);
        }
      }
      row.append(heading, actions);
      list.append(row);
    }
    icons();
  }
  async function scan() {
    inventory = null;
    $('skills-list').replaceChildren();
    $('skills-status').textContent = '正在扫描…';
    $('skills-refresh').disabled = true;
    try { inventory = await api('local-skills'); showSkills(); }
    catch (e) { $('skills-status').textContent = e.message; }
    finally { $('skills-refresh').disabled = false; }
  }
  $('skills-open').hidden = false;
  $('skills-open').onclick = () => { $('skills-dialog').showModal(); scan(); };
  $('skills-search').oninput = $('skills-client').onchange = $('skills-diff').onchange = showSkills;
  $('skills-refresh').onclick = scan;

  const field = $('profile-form').elements.model, hint = $('model-reference');
  const library = $('catalog-dialog'), search = $('catalog-search');
  let catalog;
  function filterCatalog() {
    if (!catalog) return;
    const list = $('catalog-list');
    const query = search.value.trim().toLowerCase();
    const entries = Object.entries(catalog).filter(([id, ref]) =>
      (id + ' ' + ref.provider).toLowerCase().includes(query) && ref.context >= Number($('catalog-context').value) &&
      (!$('catalog-image').checked || ref.image) && (!$('catalog-tools').checked || ref.tools));
    list.replaceChildren();
    for (const [id, ref] of entries.sort(([a], [b]) => a.localeCompare(b))) {
      const button = el('button');
      button.type = 'button';
      const details = [ref.provider, '上下文 ' + format(ref.context), ref.output && '输出 ' + format(ref.output),
        ref.image && '图片', ref.tools && '工具调用'];
      button.append(el('strong', '', id), el('small', '', details.filter(Boolean).join(' · ')), icon('chevron-right'));
      button.onclick = () => {
        field.value = id;
        $('model-list').value = id;
        field.dispatchEvent(new Event('input'));
        library.close();
      };
      list.append(button);
    }
    if (!entries.length) list.append(el('small', '', '未找到匹配的模型'));
    list.scrollTop = 0;
    lucide.createIcons({ root: list });
    $('catalog-status').textContent = 'Models.dev · ' + entries.length + ' 个模型，实际可用性以服务商为准';
  }
  $('catalog-open').hidden = false;
  $('catalog-open').onclick = async () => {
    library.querySelector('form').reset();
    library.showModal();
    search.focus();
    try {
      catalog ??= (await api('model-catalog')).result;
      filterCatalog();
    } catch (e) { $('catalog-status').textContent = e.message; }
  };
  library.oninput = filterCatalog;
  search.onkeydown = e => {
    if (e.key !== 'Enter' || e.isComposing) return;
    e.preventDefault();
    $('catalog-list').querySelector('button')?.click();
  };
  let timer;
  field.addEventListener('input', () => {
    clearTimeout(timer);
    hint.hidden = true;
    const model = field.value.trim();
    if (!model) return;
    timer = setTimeout(async () => {
      const data = await api('model-reference', { model }).catch(() => null);
      const ref = data?.result;
      if (!ref || model !== field.value.trim()) return;
      const labels = ['上下文 ' + format(ref.context)];
      if (ref.output) labels.push('最大输出 ' + format(ref.output));
      if (ref.image) labels.push('图片');
      if (ref.tools) labels.push('工具调用');
      hint.textContent = labels.join(' · ') + '（Models.dev 参考）';
      hint.hidden = false;
    }, 150);
  });
})();
