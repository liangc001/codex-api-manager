import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Manager, parseConfig, officialConfig } from '../core.mjs';
import { MonitorController } from '../monitor.mjs';
import { portableCodec } from '../portable.mjs';

test('history restores and reverses encrypted pairs, protecting external changes', async t => {
  const { manager } = await setup(t);
  const tx = manager.officialTransaction, api = await tx.snapshot();
  await manager.switchOfficial();
  const official = await tx.snapshot(), point = tx.history()[0];
  assert.equal(point.kind, 'official');
  assert.ok(!JSON.stringify(tx.history()).includes(profile.key));
  await tx.restorePoint(point.id);
  assert.deepEqual(await tx.snapshot(), api);
  await tx.restorePoint(tx.history()[0].id);
  assert.deepEqual(await tx.snapshot(), official);
  await fs.appendFile(manager.configPath, '\n# user edit');
  await assert.rejects(tx.restorePoint(point.id), /修改/);
  assert.match(await fs.readFile(manager.configPath,'utf8'), /user edit/);
});

test('cancelling a probe does not replace a previous test result', async t => {
  const { manager } = await setup(t);
  const id = manager.store.profiles[0].id;
  const abort = new AbortController();
  manager.connectionTests.set(id, 'previous');
  await manager.testConnection(id, async (_, {signal}) => {
    abort.abort();
    signal.throwIfAborted();
  }, abort.signal);
  assert.equal(manager.connectionTests.get(id), 'previous');
});

const profile = { name: 'Fixture API', url: 'https://api.example/v1', model: 'custom-model', key: 'fake-api-key', effort: 'high', adapter: 'none' };
const chatAuth = JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'fake-access-token', refresh_token: 'fake-refresh-token', id_token: 'fake-id-token' } });
async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'switchboard-official-'));
  t.after(async () => {
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    await fs.rm(root, { recursive: true, force: true });
  });
  const manager = new Manager({ codexHome: path.join(root, 'codex'), dataDir: path.join(root, 'data'), codec: await portableCodec(path.join(root, 'data')) });
  await manager.init(); await manager.save(profile); await manager.switchTo(manager.store.profiles[0].id);
  return { root, manager };
}

test('official config removes custom model/profile overrides and preserves unrelated settings and definitions', () => {
  const source = '# keep comment\nmodel_provider = "custom"\nmodel = "custom-model"\nmodel_reasoning_effort = "xhigh"\nprofile = "custom-profile"\nforced_login_method = "api"\ncli_auth_credentials_store = "keyring"\napproval_policy = "never"\n[model_providers.openai]\nbase_url = "https://override.example/v1"\n[model_providers.other]\nbase_url = "https://other.example/v1"\n[profiles.custom-profile]\nmodel_provider = "other"\n[projects."C:/fixture"]\ntrust_level = "trusted"\n';
  const text = officialConfig(source), parsed = parseConfig(text);
  assert.equal(parsed.model_provider, 'openai'); assert.equal(parsed.forced_login_method, 'chatgpt');
  assert.equal(parsed.model, undefined); assert.equal(parsed.profile, undefined);
  assert.equal(parsed.model_reasoning_effort, undefined); assert.equal(parsed.model_providers.openai, undefined);
  assert.equal(parsed.cli_auth_credentials_store, 'keyring'); assert.equal(parsed.approval_policy, 'never');
  assert.equal(parsed.model_providers.other.base_url, 'https://other.example/v1');
  assert.equal(parsed.profiles['custom-profile'].model_provider, 'other');
  assert.match(text, /keep comment/);
});

test('API to official prepares ChatGPT login, preserves saved APIs and supports exact undo', async t => {
  const { manager } = await setup(t);
  const before = await manager.officialTransaction.snapshot();
  const result = await manager.switchOfficial();
  assert.equal(result.loginRequired, true);
  assert.equal((await manager.state()).current.official, true);
  assert.equal((await manager.state()).profiles.length, 1);
  assert.equal(await fs.stat(manager.authPath).then(() => true, () => false), false);
  await manager.restore();
  assert.deepEqual(await manager.officialTransaction.snapshot(), before);
});

test('official login survives API switching through an encrypted backup and is restored on return', async t => {
  const { manager } = await setup(t);
  await fs.writeFile(manager.authPath, JSON.stringify({ ...JSON.parse(chatAuth), OPENAI_API_KEY: profile.key }));
  await fs.writeFile(manager.configPath, officialConfig(''));
  await manager.switchTo(manager.store.profiles[0].id);
  assert.equal(parseConfig(await fs.readFile(manager.configPath, 'utf8')).forced_login_method, undefined);
  assert.ok(manager.store.officialAuth);
  assert.ok(!(await fs.readFile(manager.storePath, 'utf8')).includes('fake-refresh-token'));
  assert.ok(!JSON.stringify(await manager.state()).includes('fake-refresh-token'));
  const result = await manager.switchOfficial();
  assert.equal(result.loginRequired, false);
  assert.equal(JSON.parse(await fs.readFile(manager.authPath, 'utf8')).OPENAI_API_KEY, undefined);
  assert.equal(JSON.parse(await fs.readFile(manager.authPath, 'utf8')).tokens.refresh_token, 'fake-refresh-token');
  assert.equal((await manager.state()).profiles.some(p => p.active), false);
});

test('official mode rejects unisolated inline providers', () => {
  assert.throws(() => officialConfig('model_providers.openai.base_url = "https://example.invalid"'), /隔离/);
  assert.throws(() => officialConfig('model_providers.other = {requires_openai_auth = true}'), /隔离/);
});

test('official auth with a leftover API field keeps tokens while removing the API fallback', async t => {
  const { manager } = await setup(t);
  await fs.writeFile(manager.authPath, JSON.stringify({ ...JSON.parse(chatAuth), OPENAI_API_KEY: profile.key }));
  await manager.switchOfficial();
  const auth = JSON.parse(await fs.readFile(manager.authPath, 'utf8'));
  assert.equal(auth.OPENAI_API_KEY, undefined); assert.ok(auth.tokens);
});

test('official mode suspends shared-auth third-party aliases and API switching safely resumes them', async t => {
  const { manager } = await setup(t);
  await fs.appendFile(manager.configPath, '\n[model_providers.old_session]\nbase_url = "https://old-session.example/v1"\nwire_api = "responses"\nrequires_openai_auth = true\n');
  await manager.switchOfficial();
  let config = parseConfig(await fs.readFile(manager.configPath, 'utf8'));
  for (const id of ['codex_api_manager', 'old_session']) {
    assert.equal(config.model_providers[id].requires_openai_auth, false);
    assert.equal(config.model_providers[id].env_key, 'API_SWITCHBOARD_API_MODE_ONLY');
  }
  await manager.switchTo(manager.store.profiles[0].id);
  config = parseConfig(await fs.readFile(manager.configPath, 'utf8'));
  assert.equal(config.model_providers.old_session.env_key, undefined);
  assert.equal(config.model_providers.old_session.requires_openai_auth, true);
  assert.equal(config.model_providers.old_session.base_url, profile.url);
});

test('environment overrides and active monitor requests prevent misleading official switches', async t => {
  const { manager } = await setup(t), before = await manager.officialTransaction.snapshot();
  const original = process.env.OPENAI_BASE_URL;
  try {
    process.env.OPENAI_BASE_URL = 'https://override.example/v1';
    await assert.rejects(manager.switchOfficial(), /环境变量/);
  } finally {
    if (original === undefined) delete process.env.OPENAI_BASE_URL; else process.env.OPENAI_BASE_URL = original;
  }
  assert.deepEqual(await manager.officialTransaction.snapshot(), before);
  const controller = new MonitorController(manager);
  controller.monitor.active.set('fixture', {});
  await assert.rejects(controller.switchOfficial(), /等待请求/);
  assert.deepEqual(await manager.officialTransaction.snapshot(), before);
});

test('official transaction failure restores the API config and auth together', async t => {
  const { manager } = await setup(t), before = await manager.officialTransaction.snapshot();
  const write = manager.officialTransaction.writeFile.bind(manager.officialTransaction);
  let failed = false;
  manager.officialTransaction.writeFile = async (index, text) => {
    if (!failed && index === 1) { failed = true; throw new Error('injected auth failure'); }
    await write(index, text);
  };
  await assert.rejects(manager.switchOfficial(), /injected/);
  assert.deepEqual(await manager.officialTransaction.snapshot(), before);
});

test('missing portable key blocks DSH-only data, official tokens and recovery journals; full copies remain usable', async t => {
  const { root } = await setup(t);
  for (const type of ['dsh-profiles.json', 'profiles.json', 'dsh-transaction.enc', 'codex-official-transaction.enc', 'dsh-txn']) {
    const dir = path.join(root, type.replaceAll('.', '-') + '-data');
    const codec = await portableCodec(dir), secret = await codec.encrypt('fake-private-value');
    if (type === 'dsh-txn') {
      await fs.mkdir(path.join(dir, type)); await fs.writeFile(path.join(dir, type, 'recovery.enc'), secret);
    } else await fs.writeFile(path.join(dir, type), type === 'dsh-profiles.json' ? JSON.stringify({ profiles: [{ encryptedKey: secret }] })
      : type === 'profiles.json' ? JSON.stringify({ profiles: [], officialAuth: secret }) : secret);
    const copied = dir + '-copy'; await fs.cp(dir, copied, { recursive: true });
    assert.equal(await (await portableCodec(copied)).decrypt(secret), 'fake-private-value');
    await fs.rm(path.join(dir, 'secrets.key'));
    await assert.rejects(portableCodec(dir), /secrets.key/);
    assert.equal(await fs.stat(path.join(dir, 'secrets.key')).then(() => true, () => false), false);
  }
});
