import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { portableCodec } from '../portable.mjs';
import { AgyAccounts } from '../agy.mjs';
import { AgyQuota, parseAgyQuota } from '../agy-quota.mjs';
import runtime from '../desktop/agy-cli.cjs';
import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const entry = (email = 'one@example.invalid', refresh = 'synthetic-refresh') => ({
  blob: Buffer.from(JSON.stringify({ auth_method: 'consumer', id_token_email: email, token: { refresh_token: refresh } })).toString('base64'),
  userName: 'antigravity', comment: '', alias: '', persist: 2, flags: 0,
});
const payload = (remaining = .72) => ({ response: 'must-not-expose-response', conversation_id: 'must-not-expose-id',
  command: { name: 'usage', data: { description: 'must-not-expose-description', groups: [{ name: 'Gemini',
    buckets: [{ id: 'gemini', name: 'Gemini Pro', remaining_fraction: remaining, reset_time: '2030-01-02T00:00:00Z', window: '5h', token: 'must-not-expose-token' }] }] } } });

async function fixture(action) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-quota-test-'));
  const codec = await portableCodec(root);
  const credentials = { value: entry(), writes: 0, async read() { return structuredClone(this.value); }, async owner() { return 'synthetic-owner'; },
    async replace() { this.writes++; throw new Error('Quota queries must never replace credentials'); } };
  const accounts = new AgyAccounts({ dataDir: root, codec, credentials }); await accounts.init();
  const id = await accounts.saveCurrent('Personal');
  try { await action({ root, accounts, credentials, codec, id }); }
  finally { await fs.rm(root, { force: true, recursive: true, maxRetries: 5, retryDelay: 100 }); }
}

test('official quota parsing exposes only remaining ratios and recovery times; zero is distinct from unavailable', () => {
  const quota = parseAgyQuota(payload(0)); assert.equal(quota[0].buckets[0].remaining, 0);
  assert.ok(!JSON.stringify(quota).includes('must-not-expose'));
  for (const invalid of [null, '0.5', -1, 2, NaN, Infinity]) assert.equal(parseAgyQuota(payload(invalid))[0].buckets[0].remaining, null);
  const invalidDate = payload(); invalidDate.command.data.groups[0].buckets[0].reset_time = 'not-a-date';
  assert.equal(parseAgyQuota(invalidDate)[0].buckets[0].resetAt, null);
  assert.throws(() => parseAgyQuota({ response: 'private-response' }), error => !error.message.includes('private-response'));
  const tooLarge = payload(); tooLarge.command.data.groups[0].buckets = Array(101).fill({}); assert.throws(() => parseAgyQuota(tooLarge), /格式异常/);
});

test('quota refresh keeps native login untouched and encrypts per-account snapshots; save and rename preserve matching snapshots', () => fixture(async ({ accounts, credentials, root, codec, id }) => {
  const original = structuredClone(credentials.value), quota = new AgyQuota({ accounts, query: async ({ onReady }) => { onReady(); return payload(); } });
  await quota.refresh();
  assert.deepEqual(credentials.value, original); assert.equal(credentials.writes, 0);
  let view = await quota.view(await accounts.state());
  assert.equal(view.currentQuota.groups[0].buckets[0].remaining, .72); assert.equal(view.accounts[0].quota.checkedAt, view.currentQuota.checkedAt);
  for (const marker of ['blob', 'refresh', 'identity', 'must-not-expose']) assert.ok(!JSON.stringify(view).includes(marker));
  await accounts.rename(id, 'Renamed'); await accounts.saveCurrent();
  assert.equal((await quota.view(await accounts.state())).accounts[0].quota.groups[0].buckets[0].remaining, .72);
  const raw = await fs.readFile(path.join(root, 'agy-accounts.enc'), 'utf8'); assert.ok(!raw.includes('example.invalid')); assert.ok(!raw.includes('Gemini'));
  const reopened = new AgyAccounts({ dataDir: root, codec, credentials }); await reopened.init();
  view = await new AgyQuota({ accounts: reopened }).view(await reopened.state()); assert.equal(view.currentQuota.groups[0].buckets[0].remaining, .72);
  credentials.value = entry('two@example.invalid', 'other');
  view = await quota.view(await accounts.state()); assert.equal(view.currentQuota, null); assert.ok(view.accounts[0].quota);
  credentials.value = entry('one@example.invalid', 're-login'); await accounts.saveCurrent();
  assert.equal((await quota.view(await accounts.state())).currentQuota, null);
}));

test('cancel, concurrent refresh and foreign account changes never replace credentials or misattribute quota', () => fixture(async ({ accounts, credentials }) => {
  let release;
  const quota = new AgyQuota({ accounts, query: ({ signal }) => new Promise(resolve => {
    release = () => resolve(payload()); signal.addEventListener('abort', release, { once: true });
  }) });
  const task = quota.refresh();
  while (!release) await new Promise(resolve => setTimeout(resolve, 1));
  await assert.rejects(quota.refresh(), /正在刷新/); quota.cancel(); assert.deepEqual(await task, { canceled: true });
  assert.equal(quota.busy, false); assert.equal((await quota.view(await accounts.state())).currentQuota, null);
  quota.query = async () => { credentials.value = entry('foreign@example.invalid', 'foreign'); return payload(); };
  await assert.rejects(quota.refresh(), /登录已变化/); assert.equal(credentials.writes, 0);
  assert.equal((await quota.view(await accounts.state())).currentQuota, null);
  accounts.pending = { kind: 'login', before: entry() }; await assert.rejects(quota.refresh(), /完成或恢复/);
}));

test('expired snapshots remain visible as stale; corrupt snapshots and unknown CLI fields do not enter UI', () => fixture(async ({ accounts }) => {
  const now = Date.parse('2029-01-01T00:00:00Z');
  const quota = new AgyQuota({ accounts, query: async () => payload(), now: () => now }); await quota.refresh();
  quota.now = () => now + 6 * 60000;
  assert.equal((await quota.view(await accounts.state())).currentQuota.stale, true);
  quota.current = null; accounts.store.accounts[0].quota.groups = 'damaged';
  assert.equal((await quota.view(await accounts.state())).currentQuota, null);
}));

test('official CLI usage uses the dedicated proxy, bounded hidden process and cancellation without exposing raw output', async () => {
  const calls = [], cli = new runtime.AgyCli({ home: os.tmpdir(), environment: { GEMINI_API_KEY: 'private-key' },
    proxy: async signal => { signal?.throwIfAborted(); return 'http://127.0.0.1:10838'; },
    execute: async (...args) => { calls.push(args); return { stdout: JSON.stringify(payload()) }; } });
  cli.requireInstallation = async () => 'C:\\fixture\\agy.exe';
  assert.deepEqual(await cli.usage(), payload());
  const [file, args, options] = calls[0]; assert.equal(file, 'C:\\fixture\\agy.exe'); assert.deepEqual(args, ['usage', '--json']);
  assert.equal(options.windowsHide, true); assert.equal(options.timeout, 30000); assert.equal(options.env.HTTPS_PROXY, 'http://127.0.0.1:10838'); assert.equal(options.env.GEMINI_API_KEY, undefined);
  cli.execute = async () => { throw new Error('private-token-and-email'); };
  await assert.rejects(cli.usage(), error => !error.message.includes('private-token'));
  cli.execute = async () => ({ stdout: 'private-non-json' }); await assert.rejects(cli.usage(), /未返回额度/);
  const abort = new AbortController(); abort.abort(); await assert.rejects(cli.usage({ signal: abort.signal }));
});

test('canceling quota waits for the owned CLI process to close before allowing account changes', async () => {
  const child = new EventEmitter(); let started = false, complete = false;
  const abort = new AbortController();
  const cli = new runtime.AgyCli({ home: os.tmpdir(), proxy: async () => 'http://127.0.0.1:10838', execute: (_file, _args, { signal }) => {
    const task = new Promise((_, reject) => { signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }); });
    task.child = child; started = true; return task;
  } });
  cli.requireInstallation = async () => 'C:\\fixture\\agy.exe';
  const task = cli.usage({ signal: abort.signal }).catch(error => { complete = true; return error; });
  while (!started) await new Promise(resolve => setTimeout(resolve, 1));
  abort.abort(); await new Promise(resolve => setImmediate(resolve)); assert.equal(complete, false);
  child.emit('close'); assert.match((await task).message, /已取消/); assert.equal(complete, true);
});

test('native Windows quota child preserves JSON and proxy environment, and is gone when cancellation completes', { skip: process.platform !== 'win32' }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-quota-native-'));
  const file = path.join(root, 'probe.exe'), source = path.join(root, 'Probe.cs'), ready = path.join(root, 'ready.txt');
  const abort = new AbortController(); let pending;
  try {
    await fs.writeFile(source, `using System;using System.IO;using System.Threading;using System.Diagnostics;
class Probe { static int Main(string[] args) {
 if(args.Length!=2 || args[0]!="usage" || args[1]!="--json" || Environment.GetEnvironmentVariable("HTTPS_PROXY")!="http://127.0.0.1:10838") return 9;
 if(Environment.GetEnvironmentVariable("SWITCHBOARD_AGY_TEST_BLOCK")=="1") {
  File.WriteAllText(Environment.GetEnvironmentVariable("SWITCHBOARD_AGY_TEST_READY"),Process.GetCurrentProcess().Id.ToString());while(true) Thread.Sleep(100);
 } Console.WriteLine(@"${JSON.stringify(payload()).replaceAll('"', '""')}");return 0;
} }`);
    await promisify(execFile)(path.join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'), ['/nologo', '/out:' + file, source], { windowsHide: true });
    const environment = { ...process.env, SWITCHBOARD_AGY_TEST_READY: ready };
    const cli = new runtime.AgyCli({ home: root, environment, proxy: async () => 'http://127.0.0.1:10838' }); cli.requireInstallation = async () => file;
    assert.deepEqual(await cli.usage(), payload());
    environment.SWITCHBOARD_AGY_TEST_BLOCK = '1';
    pending = cli.usage({ signal: abort.signal }).catch(error => error);
    const deadline = Date.now() + 10000;
    while (!await fs.stat(ready).catch(() => false)) { if (Date.now() >= deadline) throw new Error('Native quota probe did not start'); await new Promise(resolve => setTimeout(resolve, 20)); }
    const pid = Number(await fs.readFile(ready, 'utf8')); abort.abort(); assert.match((await pending).message, /已取消/);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  } finally { abort.abort(); await pending; await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});
