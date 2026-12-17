import test from 'node:test';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { normalizeUsage, queryUsage } from '../core.mjs';
import { dailyRows, history, usageCsv } from '../desktop/history.cjs';
import { scanSkills, openSkill, copySkill } from '../desktop/skills.cjs';
import { mkdtemp, mkdir, writeFile, rm, symlink, readdir } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

test('model totals include cache and reject inconsistent breakdowns', () => {
  const day = { date: '2026-12-16', totalTokens: 20, totalCost: 0 };
  const rows = dailyRows(JSON.stringify({ daily: [
    { ...day, models: { example: { totalTokens: 20 } } },
    { ...day, modelBreakdowns: [{ modelName: 'sample', inputTokens: 10, cacheReadTokens: 6, outputTokens: 4, missingPricing: true }] },
    { ...day, models: { partial: { totalTokens: 5 } } },
  ] }));
  assert.deepEqual(rows[0].models, [{ name: 'example', tokens: 20 }]);
  assert.deepEqual(rows[1].models, [{ name: 'sample', tokens: 20 }]);
  assert.equal(rows[1].cost, null);
  assert.equal(rows[2].models, undefined);
});

test('skill comparison ignores line endings and keeps contents private', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'skills-compare-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const homes = { codex: path.join(root, 'a'), claude: path.join(root, 'b') };
  for (const home of Object.values(homes)) {
    const dir = path.join(home, 'skills', 'example');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'SKILL.md'), home === homes.codex ? 'private\r\n' : 'private\n');
  }
  const second = path.join(homes.claude, 'skills', 'example', 'SKILL.md');
  for (const [status, content] of [['same', null], ['different', 'changed'], ['unknown', 'x'.repeat(1048577)]]) {
    if (content) await writeFile(second, content);
    const { skills } = await scanSkills(homes);
    assert.deepEqual(skills, Object.keys(homes).map(client => ({ client, name: 'example', comparison: status })));
  }
});

test('local skills require an installed manifest and an exact match before opening', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'skills-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = path.join(home, 'skills', 'demo');
  await mkdir(root, { recursive: true });
  await mkdir(path.join(home, 'skills', 'empty'));
  await writeFile(path.join(root, 'SKILL.md'), 'private');
  const homes = { codex: home };
  const { skills } = await scanSkills(homes);
  assert.deepEqual(skills, [{ client: 'codex', name: 'demo' }]);
  const calls = [];
  const shell = { openPath: async folder => { calls.push(folder); } };
  await openSkill(homes, skills[0], shell);
  await assert.rejects(openSkill(homes, { client: 'codex', name: '../demo' }, shell));
  assert.deepEqual(calls, [root]);
});

test('CSV only includes numeric daily totals and known clients', () => {
  const row = { date:'2026-11-04', client:'codex', tokens:34, cost:null, key:'secret' };
  assert.equal(usageCsv([row]).split('\r\n')[1], '2026-11-04,codex,34,');
  for (const invalid of [{ date:'=2+2' }, { client:'=2+2' }, { tokens:'=2+2' }, { cost:-5 }])
    assert.throws(() => usageCsv([{ ...row, ...invalid }]));
});

test('local skill copy preserves directories, refuses overwrite and removes incomplete copies', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'skill-copy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const homes = { codex: path.join(root, '源'), claude: path.join(root, '目标') };
  const from = path.join(homes.codex, 'skills', 'sample');
  const to = path.join(homes.claude, 'skills', 'sample');
  await mkdir(path.join(from, 'assets'), { recursive: true });
  await mkdir(homes.claude);
  await writeFile(path.join(from,'SKILL.md'), 'demo');
  await writeFile(path.join(from,'assets','demo'), 'data');
  const request = { client:'codex', target:'claude', name:'sample' };
  await assert.rejects(copySkill(homes, { ...request, name:'../sample' }));
  await symlink(homes.claude, path.join(from,'link'), 'junction');
  await assert.rejects(copySkill(homes, request), /链接/);
  assert.deepEqual(await readdir(path.dirname(to)), []);
  await rm(path.join(from,'link'), { recursive: true });
  await copySkill(homes, request);
  await assert.rejects(copySkill(homes, request), /同名/);
  assert.equal(await readFile(path.join(to,'assets','demo'), 'utf8'), 'data');
});

test('statistics and configuration history have unique controls', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  for (const id of ['stats-open', 'stats-client', 'history-open', 'history-client'])
    assert.equal(html.split('id="' + id + '"').length, 2);
});

test('ccusage exposes only daily aggregates across both formats', async () => {
  const day = { date: '2026-10-01', totalTokens: 42, models: ['private'] };
  for (const price of [{ totalCost: 2 }, { costUSD: 2 }]) {
    assert.deepEqual(dailyRows(JSON.stringify({ daily: [{ ...day, ...price }] })), [{ date: day.date, tokens: 42, cost: 2 }]);
  }
  await assert.rejects(history('--help', false));
  assert.throws(() => dailyRows('{"daily":[{}]}'));
});

test('balance-only accounts and official endpoint stay scoped', async () => {
  assert.equal(normalizeUsage('sub2api', { balance: '0' }).remaining, 0);
  const result = await queryUsage({ adapter: 'auto', url: 'https://api.deepseek.com/v1' }, 'test', async url => {
    assert.equal(url, 'https://api.deepseek.com/user/balance');
    return Response.json({ balance_infos: [{ currency: 'CNY', total_balance: '5', granted_balance: '2', topped_up_balance: '3' }] });
  });
  assert.equal(result.granted, 2);
  assert.equal(result.remaining, 5);
  assert.equal(result.toppedUp, 3);
});

test('unrecognized usage falls back on the same relay', async () => {
  const calls = [];
  const result = await queryUsage({ adapter: 'auto', url: 'https://relay.example/v1' }, 'test', async url => {
    calls.push(url);
    return Response.json(calls.length === 1 ? {} : { data: { total_available: 12, total_used: 1 } });
  });
  assert.deepEqual(calls, ['https://relay.example/v1/usage', 'https://relay.example/api/usage/token']);
  assert.equal(result.remaining, 12);
});
