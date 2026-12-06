import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { GeminiAccounts, googleIdentity } from '../gemini.mjs';
import { portableCodec } from '../portable.mjs';
import runtime from '../desktop/gemini-cli.cjs';

async function fixture(action) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gemini-accounts-'));
  const home = path.join(root, 'google-home/.gemini'), dataDir = path.join(root, 'data');
  const codec = await portableCodec(dataDir);
  const identities = new Map();
  const manager = new GeminiAccounts({ home, dataDir, codec, environment: {}, identify: async tokens => identities.get(tokens.access_token) });
  await manager.init();
  const login = async (address, token, folder = home) => {
    identities.set('access-' + token, address);
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, 'oauth_creds.json'), JSON.stringify({ refresh_token: token, access_token: 'access-' + token, expiry_date: 12345 }));
    await fs.writeFile(path.join(folder, 'google_accounts.json'), JSON.stringify({ active: address, old: [] }));
  };
  try { await action({ root, home, dataDir, codec, manager, login }); }
  finally { await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
}

test('Google account vault encrypts identity and tokens, saves distinct accounts and preserves refreshed credentials', () => fixture(async ({ manager, login, dataDir }) => {
  await login('first@example.invalid', 'refresh-one'); const first = await manager.saveCurrent('Personal');
  await login('second@example.invalid', 'refresh-two'); const second = await manager.saveCurrent('Work');
  assert.notEqual(first, second);
  await login('first@example.invalid', 'refresh-one-rotated');
  const same = await manager.saveCurrent(); assert.equal(same, first);
  const state = await manager.state();
  assert.equal(state.accounts.length, 2); assert.equal(state.accounts.find(item => item.id === first).active, true);
  for (const marker of ['refresh-one', 'access-refresh', 'credentials']) assert.ok(!JSON.stringify(state).includes(marker));
  const encrypted = await fs.readFile(path.join(dataDir, 'gemini-accounts.enc'), 'utf8');
  for (const marker of ['example.invalid', 'refresh-one', 'Personal']) assert.ok(!encrypted.includes(marker));
  await manager.switchTo(second);
  await manager.switchTo(first);
  assert.equal(JSON.parse(await fs.readFile(path.join(manager.home, 'oauth_creds.json'))).refresh_token, 'refresh-one-rotated');
}));

test('switching Google accounts updates actual OAuth credentials and auth mode, preserving unrelated settings and other CLIs', () => fixture(async ({ manager, login, home, root }) => {
  await login('first@example.invalid', 'refresh-first'); const first = await manager.saveCurrent();
  const isolated = path.join(root, 'isolated'); await login('second@example.invalid', 'refresh-second', isolated);
  const second = await manager.captureLogin(isolated, 'Team');
  const settings = { theme: 'keep', mcpServers: { test: { command: 'keep' } }, security: { folderTrust: { enabled: true }, auth: { selectedType: 'gemini-api-key', other: 123 } } };
  await fs.writeFile(path.join(home, 'settings.json'), JSON.stringify(settings));
  const before = await manager.snapshot();
  await manager.switchTo(second);
  const after = await manager.snapshot(), changed = JSON.parse(after['settings.json']);
  assert.equal(JSON.parse(after['oauth_creds.json']).refresh_token, 'refresh-second');
  assert.equal(JSON.parse(after['google_accounts.json']).active, 'second@example.invalid');
  assert.deepEqual(changed.mcpServers, settings.mcpServers); assert.equal(changed.security.auth.other, 123);
  assert.equal(changed.security.auth.selectedType, 'oauth-personal'); assert.equal(changed.security.folderTrust.enabled, true);
  assert.equal((await manager.state()).accounts.find(item => item.id === second).active, true);
  await manager.restore(); assert.deepEqual(await manager.snapshot(), before);
  await manager.rename(first, 'Renamed'); assert.equal((await manager.state()).accounts.find(item => item.id === first).name, 'Renamed');
  await manager.remove(first); assert.deepEqual(await manager.snapshot(), before);
  assert.deepEqual((await fs.readdir(root)).sort(), ['data', 'google-home', 'isolated']);
}));

test('untracked existing Google login is saved before switching and remains recoverable', () => fixture(async ({ manager, login, root }) => {
  const isolated = path.join(root, 'new'); await login('new@example.invalid', 'refresh-new', isolated);
  const id = await manager.captureLogin(isolated);
  await login('original@example.invalid', 'refresh-original');
  await manager.switchTo(id);
  const state = await manager.state(); assert.equal(state.accounts.length, 2);
  const original = state.accounts.find(item => item.email === 'original@example.invalid');
  await manager.switchTo(original.id);
  assert.equal(JSON.parse((await manager.snapshot())['oauth_creds.json']).refresh_token, 'refresh-original');
}));

test('running CLI, encrypted OS storage, malformed login and external changes prevent destructive switches', () => fixture(async ({ manager, login, home }) => {
  await login('one@example.invalid', 'refresh-one'); const id = await manager.saveCurrent();
  const before = await manager.snapshot();
  manager.running = async () => true;
  await assert.rejects(manager.switchTo(id), /请先退出/); assert.deepEqual(await manager.snapshot(), before);
  manager.running = async () => false;
  manager.environment.GEMINI_FORCE_ENCRYPTED_FILE_STORAGE = 'true';
  await assert.rejects(manager.switchTo(id), /系统凭据/);
  manager.environment = {};
  await fs.writeFile(path.join(home, 'oauth_creds.json'), '{"private-syntax-marker":');
  const state = await manager.state(); assert.ok(!state.configError.includes('private-syntax-marker'));
  await assert.rejects(manager.switchTo(id), /JSON/);
  await login('one@example.invalid', 'refresh-one'); await manager.switchTo(id);
  await fs.writeFile(path.join(home, 'settings.json'), '{"changedByUser":true}');
  await assert.rejects(manager.restore(), /未覆盖/);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(home, 'settings.json'))), { changedByUser: true });
}));

test('failed vault persistence rolls back actual login files and encrypted recovery completes after restart', () => fixture(async ({ manager, login, root, codec, dataDir, home }) => {
  await login('first@example.invalid', 'refresh-first'); await manager.saveCurrent();
  const isolated = path.join(root, 'second'); await login('second@example.invalid', 'refresh-second', isolated);
  const id = await manager.captureLogin(isolated), before = await manager.snapshot();
  manager.persist = async () => { throw new Error('simulated disk failure'); };
  await assert.rejects(manager.switchTo(id), /simulated/);
  assert.deepEqual(await manager.snapshot(), before);
  const reopened = new GeminiAccounts({ dataDir, codec, home, environment: {} }); await reopened.init();
  assert.equal((await reopened.state()).configError, '');
  await assert.rejects(fs.stat(path.join(dataDir, 'gemini-switch-recovery.enc')), { code: 'ENOENT' });
  assert.deepEqual(await reopened.snapshot(), before);
}));

test('missing portable encryption key is never regenerated for Google accounts', () => fixture(async ({ manager, login, dataDir }) => {
  await login('private@example.invalid', 'refresh-private'); await manager.saveCurrent();
  await fs.unlink(path.join(dataDir, 'secrets.key'));
  await assert.rejects(portableCodec(dataDir), /缺少 secrets.key/);
  await assert.rejects(fs.stat(path.join(dataDir, 'secrets.key')), { code: 'ENOENT' });
}));

test('Google terminal environment removes competing auth and uses intended proxy without exposing tokens', () => {
  const env = runtime.googleEnvironment({ GEMINI_API_KEY: 'secret', google_api_key: 'other', GOOGLE_APPLICATION_CREDENTIALS: 'file',
    GOOGLE_GENAI_USE_VERTEXAI: 'true', GEMINI_FORCE_ENCRYPTED_FILE_STORAGE: 'true', GEMINI_CLI_HOME: 'old', NO_BROWSER: '1',
    HTTPS_PROXY: 'old-proxy', Keep: 'yes' }, { loginHome: 'isolated', proxy: { HTTPS_PROXY: 'http://127.0.0.1:10839' } });
  assert.equal(env.GEMINI_CLI_HOME, 'isolated'); assert.equal(env.Keep, 'yes');
  assert.equal(env.GEMINI_FORCE_ENCRYPTED_FILE_STORAGE, 'false'); assert.equal(env.GOOGLE_GENAI_USE_GCA, 'true');
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:10839');
  for (const key of ['GEMINI_API_KEY', 'google_api_key', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_GENAI_USE_VERTEXAI', 'NO_BROWSER']) assert.equal(env[key], undefined);
  const rows = [{ id: 1, parent: 0, gemini: false }, { id: 2, parent: 1, gemini: true }, { id: 3, parent: 2, gemini: true }];
  assert.equal(runtime.runningFrom(rows, [1]), false);
  assert.equal(runtime.runningFrom([...rows, { id: 4, parent: 0, gemini: true }], [1]), true);
});

test('official CLI login uses an isolated home, auto-captures credentials and cancellation never changes the current Google login', () => fixture(async ({ manager, login, root }) => {
  await login('original@example.invalid', 'refresh-original'); const before = await manager.snapshot();
  const children = [], options = [];
  const cli = new runtime.GeminiCli({ root: path.join(root, 'sessions'), home: root, accounts: manager, environment: {}, processes: async () => [],
    launch: opts => { options.push(opts); const child = new EventEmitter(); child.pid = 123; child.unref = () => {}; children.push(child); process.nextTick(() => child.emit('spawn')); return child; } });
  cli.installed = async () => true;
  await cli.beginLogin();
  const isolatedHome = path.join(options[0].env.GEMINI_CLI_HOME, '.gemini');
  assert.notEqual(isolatedHome, manager.home);
  assert.equal((await cli.pollLogin()).phase, 'waiting');
  await login('new@example.invalid', 'refresh-new', isolatedHome);
  assert.equal((await cli.pollLogin()).phase, 'complete');
  assert.equal((await manager.state()).accounts.length, 1);
  assert.deepEqual(await manager.snapshot(), before);
  await login('new@example.invalid', 'refresh-rotated', isolatedHome); await cli.pollLogin();
  assert.equal(manager.store.accounts[0].credentials.refresh_token, 'refresh-rotated');
  children[0].emit('exit', 0); await cli.pollLogin();
  await assert.rejects(fs.stat(options[0].cwd), { code: 'ENOENT' });
  await cli.beginLogin(); await cli.cancelLogin();
  await login('canceled@example.invalid', 'refresh-canceled', path.join(options[1].env.GEMINI_CLI_HOME, '.gemini'));
  await cli.pollLogin(); assert.equal((await manager.state()).accounts.length, 1);
  children[1].emit('exit', 0); await cli.close();
  assert.deepEqual(await manager.snapshot(), before);
}));

test('Windows process detection identifies a real synthetic Gemini process and excludes only the owned login tree', { skip: process.platform !== 'win32' }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gemini-process-'));
  let child;
  try {
    const file = path.join(root, 'node_modules/@google/gemini-cli/dist/index.js');
    await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, 'setInterval(() => {}, 1000)');
    child = spawn(process.execPath, [file], { windowsHide: true, stdio: 'ignore' });
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    const rows = await runtime.processSnapshot();
    assert.equal(rows.find(row => row.id === child.pid)?.gemini, true);
    assert.equal(runtime.runningFrom(rows.filter(row => row.id === child.pid)), true);
    assert.equal(runtime.runningFrom(rows.filter(row => row.id === child.pid), [child.pid]), false);
  } finally {
    if (child && child.exitCode === null) { const closed = new Promise(resolve => child.once('exit', resolve)); child.kill(); await closed; }
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('Google identity lookup uses only the fixed HTTPS endpoint and never exposes token/error bodies or follows redirects', async () => {
  const tokens = { access_token: 'synthetic-identity-secret' };
  const address = await googleIdentity(tokens, async (url, options) => {
    assert.equal(url, 'https://www.googleapis.com/oauth2/v2/userinfo');
    assert.equal(options.headers.Authorization, 'Bearer synthetic-identity-secret');
    assert.equal(options.redirect, 'manual'); assert.equal(options.cache, 'no-store');
    return Response.json({ email: 'Verified@Example.invalid', name: 'discard-me', private: 'discard-me' });
  });
  assert.equal(address, 'verified@example.invalid');
  for (const status of [401, 403, 302, 500]) {
    await assert.rejects(googleIdentity(tokens, async () => new Response('synthetic-identity-secret echoed by server', { status,
      headers: { Location: 'https://foreign.example.invalid' } })), error => !error.message.includes(tokens.access_token) && /Google/.test(error.message));
  }
});

test('an actual-account/cache mismatch never saves or overwrites a Google login', () => fixture(async ({ manager, login, dataDir }) => {
  await login('wrong-cache@example.invalid', 'refresh-actual');
  manager.identify = async () => 'actual@example.invalid';
  await assert.rejects(manager.saveCurrent(), /实际账号与缓存邮箱不一致/);
  assert.equal((await manager.state()).accounts.length, 0);
  await assert.rejects(fs.stat(path.join(dataDir, 'gemini-accounts.enc')), { code: 'ENOENT' });
}));

test('portable Google accounts survive moving computers without writing the new CLI until an explicit switch', () => fixture(async ({ manager, login, root, dataDir }) => {
  await login('portable@example.invalid', 'refresh-portable'); const id = await manager.saveCurrent();
  const moved = path.join(root, 'moved-data'), newHome = path.join(root, 'new-computer/.gemini');
  await fs.cp(dataDir, moved, { recursive: true });
  const account = new GeminiAccounts({ dataDir: moved, home: newHome, codec: await portableCodec(moved), environment: {},
    identify: async () => { throw new Error('No lookup is needed for a saved verified account'); } });
  await account.init();
  assert.equal((await account.state()).accounts[0].id, id);
  await assert.rejects(fs.stat(newHome), { code: 'ENOENT' });
  await account.switchTo(id);
  assert.equal(JSON.parse(await fs.readFile(path.join(newHome, 'oauth_creds.json'))).refresh_token, 'refresh-portable');
}));
