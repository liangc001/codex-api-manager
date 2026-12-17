(() => {
  if (!window.codexManager) return;
  const panel = $('tunnel-panel'), form = $('tunnel-edit'), list = $('tunnel-list');
  const error = $('tunnel-error'), add = $('tunnel-new');
  let editing, saving = false, generation = 0;
  function fail(e) {
    error.hidden = false;
    error.textContent = e.message;
  }
  function button(label, symbol, action, primary = false) {
    const b = el('button', primary ? 'tunnel-launch' : 'icon plain');
    b.title = label;
    b.setAttribute('aria-label', label);
    b.onclick = action;
    const icon = el('i');
    icon.dataset.lucide = symbol;
    b.append(icon);
    if (primary) b.append(el('span', '', label));
    return b;
  }
  function edit(item = {}) {
    editing = item.id;
    error.hidden = list.hidden = add.hidden = true;
    form.hidden = $('tunnel-actions').hidden = false;
    $('tunnel-title').textContent = editing ? '编辑 SSH 隧道' : '新建 SSH 隧道';
    form.reset();
    form.elements.key.required = !editing;
    form.elements.key.placeholder = editing ? '目标不变时留空保留' : '填写模型服务密钥';
    for (const field of form.elements) {
      if (field.name !== 'key' && Object.hasOwn(item, field.name)) field.value = item[field.name];
    }
    form.elements.name.focus();
  }
  async function remove(item) {
    if (!confirm('删除此隧道及对应的 DSH API？')) return;
    try {
      await api('delete', { id: item.id, client: 'dsh' });
      await show();
      await load();
    } catch (e) { fail(e); }
  }
  async function launch(item) {
    if (busy || saving || restartPending) return;
    panel.close();
    $('settings-dialog').close();
    await selectClient('dsh');
    if (!isDsh() || busy) return;
    await run(async () => {
      notice('正在验证 SSH 与模型…');
      await api('switch', { id: item.id, client: 'dsh' });
      notice('已切换到 ' + item.name);
    });
  }
  async function show() {
    const seq = ++generation;
    if (!panel.open) panel.showModal();
    form.reset();
    form.hidden = $('tunnel-actions').hidden = error.hidden = true;
    list.hidden = add.hidden = false;
    $('tunnel-title').textContent = 'SSH 隧道';
    add.disabled = true;
    list.replaceChildren();
    try {
      const { rows } = await api('tunnel-list');
      if (seq !== generation) return;
      add.disabled = false;
      for (const item of rows) {
        const row = el('div', 'tunnel-row'), info = el('div');
        const url = 'http://127.0.0.1:' + item.localPort + '/v1';
        info.append(el('strong', '', item.name), el('small', '',
          [item.listening ? '监听中' : '待连接', item.alias, item.model].join(' · ')), el('code', '', url));
        const copy = button('复制本地 API 地址', 'copy', async () => {
          try {
            await navigator.clipboard.writeText(url);
            const check = el('i');
            check.dataset.lucide = 'check';
            copy.replaceChildren(check);
            icons();
            setTimeout(() => {
              const icon = el('i');
              icon.dataset.lucide = 'copy';
              copy.replaceChildren(icon);
              icons();
            }, 1500);
          } catch { fail(new Error('无法写入剪贴板，请手动复制地址。')); }
        });
        row.append(info, copy, button('编辑', 'pencil', () => edit(item)),
          button('删除', 'trash-2', () => remove(item)), button('切换', 'play', () => launch(item), true));
        list.append(row);
      }
      if (!rows.length) list.append(el('p', '', '暂无 SSH 隧道'));
      icons();
    } catch (e) { if (seq === generation) fail(e); }
  }
  async function save() {
    if (saving || !form.reportValidity()) return;
    saving = true;
    $('tunnel-save').disabled = true;
    try {
      await api('tunnel-save', { ...Object.fromEntries(new FormData(form)), id: editing });
      await show();
      await load();
    } catch (e) { fail(e); }
    finally { saving = false; $('tunnel-save').disabled = false; }
  }
  $('tunnel-open').onclick = show;
  add.onclick = () => edit();
  $('tunnel-back').onclick = show;
  $('tunnel-save').onclick = save;
  form.onsubmit = e => { e.preventDefault(); save(); };
  $('tunnel-close').onclick = () => { if (!saving) panel.close(); };
  panel.oncancel = e => { if (saving) e.preventDefault(); };
  panel.onclose = () => { generation++; form.reset(); };
  $('advanced-launch').hidden = false;
})();
