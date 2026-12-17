const path = require('node:path');
const run = require('node:util').promisify(require('node:child_process').execFile);
const pending = new Map();

function dailyRows(stdout) {
  const { daily } = JSON.parse(stdout);
  if (!Array.isArray(daily)) throw new Error('Invalid report');
  return daily.map(row => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(row.date) || !Number.isSafeInteger(row.totalTokens) || row.totalTokens < 0)
      throw new Error('Invalid daily total');
    const cost = row.costUSD ?? row.totalCost;
    const report = { date: row.date, tokens: row.totalTokens, cost: Number.isFinite(cost) && cost >= 0 ? cost : null };
    const entries = Array.isArray(row.modelBreakdowns)
      ? row.modelBreakdowns.map(item => [item.modelName, item]) : Object.entries(row.models || {});
    const models = [];
    for (const [name, value] of entries) {
      if (!value || typeof value !== 'object') continue;
      const tokens = value.totalTokens ?? (value.inputTokens + value.outputTokens +
        (value.cacheReadTokens ?? 0) + (value.cacheCreationTokens ?? 0));
      if (!Number.isSafeInteger(tokens) || tokens <= 0) continue;
      if (value.missingPricing) report.cost = null;
      const safe = typeof name === 'string' && /^[a-z0-9][a-z0-9._:+/-]{0,99}$/i.test(name) && !/sk-|^https?:/i.test(name);
      models.push({ name: safe ? name : '其他模型', tokens });
    }
    if (models.length && models.reduce((sum, item) => sum + item.tokens, 0) === report.tokens) report.models = models;
    return report;
  });
}

async function history(client, packaged) {
  if (!['codex', 'dsh', 'claude'].includes(client)) throw new Error('不支持此客户端。');
  if (pending.has(client)) return pending.get(client);
  const dir = packaged ? path.join(process.resourcesPath, 'ccusage')
    : path.resolve(__dirname, '../node_modules/@ccusage/ccusage-win32-x64');
  const job = run(path.join(dir, 'bin', 'ccusage.exe'), [client, 'daily', '--offline', '--json', '--last', '30',
    '--timezone', Intl.DateTimeFormat().resolvedOptions().timeZone], {
    windowsHide: true, timeout: 60000, maxBuffer: 4194304, cwd: dir
  }).then(({ stdout }) => dailyRows(stdout)).catch(e => {
    throw new Error(e.code === 'ENOENT' ? '统计组件缺失，请使用完整版本。' :
      e.killed ? '统计超时，请稍后重试。' : '无法读取本机用量记录。');
  }).finally(() => pending.delete(client));
  pending.set(client, job);
  return job;
}

function usageCsv(rows) {
  if (!Array.isArray(rows) || !rows.length || rows.length > 90) throw new Error('无效的统计记录。');
  const lines = ['日期,客户端,Token,预估费用(USD)'];
  for (const { date, client, tokens, cost } of rows) {
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !['codex','claude','dsh'].includes(client) ||
        !Number.isSafeInteger(tokens) || tokens < 0 || (cost !== null && (!Number.isFinite(cost) || cost < 0)))
      throw new Error('无效的统计记录。');
    lines.push([date, client, tokens, cost ?? ''].join(','));
  }
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

module.exports = { history, dailyRows, usageCsv };
