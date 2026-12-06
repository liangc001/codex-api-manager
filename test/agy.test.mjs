import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { AgyAccounts, sameCredential, agyIdentity } from '../agy.mjs';
import { portableCodec } from '../portable.mjs';
import native from '../desktop/agy-credentials.cjs';
import runtime from '../desktop/agy-cli.cjs';
import vpn from '../desktop/vpn-client.cjs';

const entry = (email, token) => ({ blob: Buffer.from(JSON.stringify({ auth_method: 'consumer', id_token_email: email,
  token: { access_token: 'access-' + token, refresh_token: token, expiry: '2030-01-01T00:00:00Z', token_type: 'Bearer' } })).toString('base64'),
  userName: 'antigravity', comment: '', alias: '', flags: 0, persist: 2 });

async function fixture(action) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'switchboard-agy-test-'));
  const dataDir = path.join(root, 'data'), codec = await portableCodec(dataDir);
  const bridge = { value: entry('original@example.invalid', 'refresh-original'), writes: 0, ownerId: 'fixture-machine-one',
    async read() { return structuredClone(this.value); }, async owner() { return this.ownerId; },
    async replace(before, after) { if (!sameCredential(before, this.value)) throw new Error('foreign change'); this.value = structuredClone(after); this.writes++; } };
  const accounts = new AgyAccounts({ dataDir, codec, credentials: bridge, home: path.join(root, 'agy-settings') });
  await accounts.init();
  try { await action({ root, dataDir, codec, bridge, accounts }); }
  finally { await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
}

test('agy saves and switches whole native credentials, preserving unlisted current accounts and refreshed tokens', () => fixture(async ({ accounts, bridge, dataDir }) => {
  const original = await accounts.saveCurrent('Personal');
  const team = await accounts.saveEntry(entry('team@example.invalid', 'refresh-team'), 'Work');
  bridge.value = entry('original@example.invalid', 'refresh-rotated');
  await accounts.switchTo(team); assert.equal(agyIdentity(bridge.value).email, 'team@example.invalid');
  await accounts.switchTo(original); assert.deepEqual(bridge.value, entry('original@example.invalid', 'refresh-rotated'));
  const state = await accounts.state(); assert.equal(state.accounts.length, 2); assert.equal(state.accounts.find(row => row.id === original).active, true);
  for (const marker of ['refresh-', 'access-', 'blob', 'userName']) assert.ok(!JSON.stringify(state).includes(marker));
  const bytes = await fs.readFile(path.join(dataDir, 'agy-accounts.enc'), 'utf8');
  for (const marker of ['example.invalid', 'refresh-', 'Personal']) assert.ok(!bytes.includes(marker));
  await accounts.restore(); assert.equal(agyIdentity(bridge.value).email, 'team@example.invalid');
  await accounts.rename(team, 'Renamed'); await accounts.remove(original);
  assert.equal((await accounts.state()).accounts[0].name, 'Renamed');
  assert.equal(agyIdentity(bridge.value).email, 'team@example.invalid');
}));

test('running agy, unsupported credentials and native foreign changes are preserved', () => fixture(async ({ accounts, bridge }) => {
  const target = await accounts.saveEntry(entry('team@example.invalid', 'refresh-team'));
  const before = structuredClone(bridge.value);
  accounts.running = async () => true;
  await assert.rejects(accounts.switchTo(target), /请先退出/); assert.deepEqual(bridge.value, before);
  accounts.running = async () => false;
  bridge.replace = async () => { bridge.value = entry('foreign@example.invalid', 'foreign'); throw new Error('foreign change'); };
  await assert.rejects(accounts.switchTo(target), /foreign change/);
  assert.equal(agyIdentity(bridge.value).email, 'foreign@example.invalid'); assert.ok(accounts.pending);
  const unsupported = { ...before, blob: Buffer.from('{"auth_method":"business","token":"private-marker"}').toString('base64') };
  assert.throws(() => agyIdentity(unsupported), error => /个人登录/.test(error.message) && !error.message.includes('private-marker'));
}));

test('failed account persistence rolls back native login and journal; recovery never overwrites an unknown credential automatically', () => fixture(async ({ accounts, bridge, codec, dataDir }) => {
  await accounts.saveCurrent(); const target = await accounts.saveEntry(entry('team@example.invalid', 'refresh-team'));
  const before = structuredClone(bridge.value), persist = accounts.persist.bind(accounts);
  let failed = false;
  accounts.persist = async value => { if (!failed) { failed = true; throw new Error('fixture disk failure'); } return persist(value); };
  await assert.rejects(accounts.switchTo(target), /disk failure/); assert.deepEqual(bridge.value, before);
  assert.equal(accounts.pending, null);
  await accounts.beginLogin(); assert.equal(bridge.value, null);
  bridge.value = entry('unknown@example.invalid', 'unknown');
  const reopened = new AgyAccounts({ dataDir, codec, credentials: bridge }); await reopened.init();
  assert.equal(agyIdentity(bridge.value).email, 'unknown@example.invalid'); assert.ok(reopened.pending);
  await reopened.recover({ force: true }); assert.deepEqual(bridge.value, before);
  assert.ok((await fs.readdir(path.join(dataDir, 'backups'))).some(name => name.startsWith('agy-unexpected-')));
}));

test('login-only flow captures a new account and restores the exact original login; cancellation restores without saving', () => fixture(async ({ accounts, bridge }) => {
  const before = structuredClone(bridge.value);
  await accounts.beginLogin('Team'); assert.equal(bridge.value, null);
  bridge.value = entry('team@example.invalid', 'refresh-team');
  const id = await accounts.finishLogin(true);
  assert.ok(id); assert.deepEqual(bridge.value, before);
  assert.equal((await accounts.state()).accounts.length, 1);
  await accounts.beginLogin(); bridge.value = entry('canceled@example.invalid', 'canceled');
  await accounts.finishLogin(false); assert.deepEqual(bridge.value, before);
  assert.equal((await accounts.state()).accounts.length, 1);
}));

test('portable agy accounts preserve a new computer login and isolate old recovery ownership', () => fixture(async ({ accounts, bridge, root, dataDir }) => {
  const id = await accounts.saveCurrent(); await accounts.beginLogin();
  const moved = path.join(root, 'moved'); await fs.cp(dataDir, moved, { recursive: true });
  const oldWrites = bridge.writes; bridge.ownerId = 'fixture-machine-two'; bridge.value = entry('second-computer@example.invalid', 'second');
  const relocated = new AgyAccounts({ dataDir: moved, codec: await portableCodec(moved), credentials: bridge }); await relocated.init();
  assert.equal(bridge.writes, oldWrites); assert.equal(relocated.pending, null);
  assert.ok((await fs.readdir(path.join(moved, 'backups'))).some(name => name.startsWith('agy-foreign-')));
  await relocated.switchTo(id); assert.equal(agyIdentity(bridge.value).email, 'original@example.invalid');
  await fs.unlink(path.join(moved, 'secrets.key')); await assert.rejects(portableCodec(moved), /缺少 secrets.key/);
}));

test('agy child environment uses only the ready dedicated proxy and removes inherited alternative auth', () => {
  const result = runtime.agyEnvironment({ Keep: 'yes', https_proxy: 'wrong', AGY_ADC_AUTH: '1', GEMINI_API_KEY: 'secret',
    GOOGLE_APPLICATION_CREDENTIALS: 'file', SSH_CONNECTION: 'remote' }, 'http://127.0.0.1:10838');
  assert.equal(result.HTTPS_PROXY, 'http://127.0.0.1:10838'); assert.equal(result.HTTP_PROXY, result.HTTPS_PROXY); assert.equal(result.ALL_PROXY, result.HTTPS_PROXY);
  for (const name of ['https_proxy', 'AGY_ADC_AUTH', 'GEMINI_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS', 'SSH_CONNECTION']) assert.equal(result[name], undefined);
  assert.equal(result.Keep, 'yes');
  assert.throws(() => runtime.agyEnvironment({}, 'http://127.0.0.1:10839'), /专用代理/);
});

test('dedicated proxy preparation waits for agy and cancellation stops only the connection started by this request', async () => {
  const client = new vpn.VpnClient({}), operations = [];
  let status = { agyReady: false, agyActive: false }, checks = 0;
  client.call = async op => { operations.push(op); if (op === 'agy') status = { agyActive: true, operation: 'agy' };
    else if (op === 'status' && ++checks > 2) status = { agyActive: true, agyReady: true, agyPort: 10838 }; return status; };
  assert.equal(await client.agyProxy({ timeout: 3000 }), 'http://127.0.0.1:10838'); assert.ok(operations.includes('agy'));
  const abort = new AbortController(); status = { agyReady: false, agyActive: false }; checks = 0;
  client.call = async op => { operations.push(op); if (op === 'agy') { abort.abort(); return { agyActive: true, operation: 'agy' }; } return status; };
  await assert.rejects(client.agyProxy({ signal: abort.signal }), /已取消/); assert.equal(operations.at(-1), 'disconnect-agy');
});

test('native Windows credential CRUD and conflict protection operate only in a unique synthetic test namespace', { skip: process.platform !== 'win32' }, async () => {
  const credentials = new native.AgyCredentials({ target: 'ApiSwitchboard.AgyTest.' + crypto.randomUUID() }); let created = false;
  try {
    assert.equal(await credentials.read(), null);
    const first = { ...entry('native@example.invalid', 'native-test'), comment: '合成测试备注' };
    await credentials.replace(null, first); created = true;
    assert.deepEqual(await credentials.read(), first);
    await assert.rejects(credentials.replace(null, entry('wrong@example.invalid', 'wrong')), /其他程序更改/);
    assert.deepEqual(await credentials.read(), first);
    await credentials.replace(first, null); created = false; assert.equal(await credentials.read(), null);
  } finally { if (created) await credentials.replace(await credentials.read(), null); }
});

test('official agy login runner waits for login-only process exit and never launches the Gemini npm command', () => fixture(async ({ accounts, bridge, root }) => {
  const original = structuredClone(bridge.value), calls = [], children = [];
  const cli = new runtime.AgyCli({ root: path.join(root, 'login'), home: root, accounts, proxy: async () => 'http://127.0.0.1:10838',
    processes: async () => [], launch: (file, args, options) => {
      calls.push({ file, args, options }); const child = new EventEmitter(); child.pid = 123; child.unref = () => {};
      child.kill = () => { process.nextTick(() => child.emit('exit', 1)); return true; }; children.push(child);
      process.nextTick(() => child.emit('spawn')); return child;
    } });
  cli.requireInstallation = async () => 'C:\\fixture\\agy.exe'; cli.supportsLogin = async () => true;
  accounts.running = () => cli.running();
  await cli.beginLogin(); assert.equal(bridge.value, null);
  assert.deepEqual(calls[0].args.slice(0, 2), ['acp', '--login']);
  bridge.value = entry('new@example.invalid', 'new');
  assert.equal((await cli.pollLogin()).phase, 'waiting'); assert.equal(accounts.store.accounts.length, 0);
  children[0].emit('exit', 0); assert.equal((await cli.pollLogin()).phase, 'complete'); assert.deepEqual(bridge.value, original);
  await cli.open(); assert.deepEqual(calls[1].args, ['--settings', '{"modelProvider":""}']);
  assert.equal(calls[1].options.env.HTTPS_PROXY, 'http://127.0.0.1:10838');
  await cli.beginLogin(); bridge.value = entry('canceled@example.invalid', 'canceled'); await cli.cancelLogin();
  assert.deepEqual(bridge.value, original); assert.equal(accounts.store.accounts.length, 1);
}));

test('corrupted recovery data blocks new agy operations without overwriting backups or native login', () => fixture(async ({ accounts, bridge, dataDir, codec }) => {
  const target = await accounts.saveEntry(entry('team@example.invalid', 'team'));
  const original = structuredClone(bridge.value), marker = 'synthetic-corrupted-recovery';
  await fs.writeFile(path.join(dataDir, 'agy-account-recovery.enc'), marker);
  const reopened = new AgyAccounts({ dataDir, codec, credentials: bridge }); await reopened.init();
  await assert.rejects(reopened.switchTo(target), /恢复/); await assert.rejects(reopened.beginLogin(), /恢复/);
  assert.deepEqual(bridge.value, original);
  assert.equal(await fs.readFile(path.join(dataDir, 'agy-account-recovery.enc'), 'utf8'), marker);
}));


test('an immediately exited console is observed, while an unconfirmed login process cannot trigger credential restoration', () => fixture(async ({ accounts, bridge, root }) => {
  const original = structuredClone(bridge.value);
  let early = true;
  const cli = new runtime.AgyCli({ root: path.join(root, 'login'), home: root, accounts,
    proxy: async () => 'http://127.0.0.1:10838', processes: async () => [], launch: () => {
      const child = new EventEmitter(); child.pid = 123; child.unref = () => {};
      child.kill = () => false; child.hasExited = () => false;
      if (early) child.exitCode = 7;
      process.nextTick(() => child.emit('spawn')); return child;
    } });
  cli.requireInstallation = async () => 'C:\\fixture\\agy.exe'; cli.supportsLogin = async () => true;
  await cli.beginLogin();
  assert.equal((await cli.pollLogin()).phase, 'attention');
  assert.match(cli.note, /7/); assert.deepEqual(bridge.value, original);
  early = false; await cli.beginLogin();
  const writes = bridge.writes;
  await assert.rejects(cli.cancelLogin(), /关闭 agy 登录窗口/);
  assert.equal(bridge.writes, writes); assert.ok(accounts.pending); assert.equal(bridge.value, null);
  cli.pending.child.emit('exit', 1); await cli.cancelLogin();
  assert.deepEqual(bridge.value, original);
}));
