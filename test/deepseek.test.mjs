import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DeepSeekManager, deepseekProfile, normalizeDeepSeekUrl } from '../deepseek.mjs';
import { portableCodec } from '../portable.mjs';
import { TransferService } from '../transfer.mjs';

const a = { name: 'Fixture A', url: 'https://api.deepseek.com', model: 'deepseek-chat', key: 'sk-test-secret-a' };
const b = { name: 'Fixture B', url: 'https://proxy.example/deepseek', model: 'deepseek-reasoner', key: 'sk-test-secret-b' };
async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'manager-deepseek-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data'), deepseekHome = path.join(root, 'deepseek');
  await fs.mkdir(deepseekHome);
  const manager = new DeepSeekManager({ dataDir, deepseekHome, codec: await portableCodec(dataDir) });
  await manager.init();
  return { root, manager, transfer: new TransferService(manager, null, {
    format: 'deepseek-api-manager', validate: deepseekProfile, serialize: ({ name, url, model, adapter }) => ({ name, url, model, adapter: adapter ?? 'none' }),
  }) };
}

test('normalizeDeepSeekUrl strips /v1 and rejects non-HTTPS', () => {
  assert.equal(normalizeDeepSeekUrl('https://api.deepseek.com/v1'), 'https://api.deepseek.com');
  assert.equal(normalizeDeepSeekUrl('https://api.deepseek.com'), 'https://api.deepseek.com');
  assert.throws(() => normalizeDeepSeekUrl('http://api.deepseek.com'), /HTTPS/);
  assert.throws(() => normalizeDeepSeekUrl('not a url'), /HTTPS/);
});

test('deepseekProfile validates name, model, and key', () => {
  const profile = deepseekProfile(a);
  assert.equal(profile.name, 'Fixture A');
  assert.equal(profile.url, 'https://api.deepseek.com');
  assert.equal(profile.model, 'deepseek-chat');
  assert.equal(profile.key, 'sk-test-secret-a');
  assert.equal(profile.adapter, 'none');
  assert.throws(() => deepseekProfile({ ...a, name: '' }), /名称和模型/);
  assert.throws(() => deepseekProfile({ ...a, model: '' }), /名称和模型/);
  assert.throws(() => deepseekProfile({ ...a, key: 'has\nnewline' }), /Key 格式/);
  assert.throws(() => deepseekProfile({ ...a, adapter: 'bogus' }), /查询类型/);
});

test('switch writes config.json, marks active, and restore undoes it', async t => {
  const { manager } = await setup(t);
  await manager.save(a); await manager.save(b);
  const [one, two] = manager.store.profiles;
  await manager.switchTo(one.id);
  const first = JSON.parse(await fs.readFile(manager.configPath, 'utf8'));
  assert.deepEqual(first, { base_url: a.url, api_key: a.key, model: a.model });
  let state = await manager.state();
  assert.equal(state.profiles.find(p => p.id === one.id).active, true);
  assert.equal(state.profiles.find(p => p.id === two.id).active, false);
  assert.equal(state.current.url, a.url);
  assert.equal(state.current.model, a.model);
  assert.equal(state.canRestore, true);
  await manager.switchTo(two.id);
  assert.deepEqual(JSON.parse(await fs.readFile(manager.configPath, 'utf8')), { base_url: b.url, api_key: b.key, model: b.model });
  await manager.restore();
  assert.deepEqual(JSON.parse(await fs.readFile(manager.configPath, 'utf8')), { base_url: a.url, api_key: a.key, model: a.model });
  // Keys are never leaked into state or the store file.
  assert.ok(!JSON.stringify(await manager.state()).includes(a.key));
  assert.ok(!(await fs.readFile(manager.storePath, 'utf8')).includes(a.key));
});

test('first switch can restore an absent file; external changes block restore', async t => {
  const { manager } = await setup(t);
  await manager.save(a);
  const [profile] = manager.store.profiles;
  await manager.switchTo(profile.id); await manager.restore();
  await assert.rejects(fs.stat(manager.configPath), { code: 'ENOENT' });
  await manager.switchTo(profile.id);
  await fs.appendFile(manager.configPath, ' ');
  await assert.rejects(manager.restore(), /其他程序修改/);
});

test('saving without a key requires an existing encrypted key or a new url', async t => {
  const { manager } = await setup(t);
  await manager.save(a);
  const [profile] = manager.store.profiles;
  // Changing the URL requires re-entering the key.
  await assert.rejects(manager.save({ ...a, id: profile.id, url: b.url, key: '' }), /重新填写/);
  // Keeping the same URL allows leaving the key empty to preserve the existing key.
  await manager.save({ ...a, id: profile.id, key: '' });
  assert.equal(await manager.readKey(profile.id), a.key);
});

test('importCurrent reads config.json into a profile', async t => {
  const { manager } = await setup(t);
  await fs.writeFile(manager.configPath, JSON.stringify({ base_url: a.url, api_key: a.key, model: a.model }));
  assert.equal(await manager.importCurrent(), true);
  const [profile] = manager.store.profiles;
  assert.equal(profile.url, a.url);
  assert.equal(profile.model, a.model);
  assert.equal(await manager.readKey(profile.id), a.key);
  // Importing again updates the existing profile instead of duplicating.
  assert.equal(await manager.importCurrent(), true);
  assert.equal(manager.store.profiles.length, 1);
});

test('model discovery queries the OpenAI-compatible /models route with Bearer', async t => {
  const { manager } = await setup(t);
  await manager.save(b);
  const id = manager.store.profiles[0].id;
  const models = await manager.listModels({ id, url: b.url }, async (url, options) => {
    assert.equal(url, b.url + '/models');
    assert.equal(options.headers.Authorization, 'Bearer ' + b.key);
    assert.equal(options.redirect, 'manual');
    return Response.json({ data: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }, { id: b.key }] });
  });
  assert.deepEqual(models, ['deepseek-chat', 'deepseek-reasoner']);
  await assert.rejects(manager.listModels({ id, url: a.url }, async () => assert.fail('unexpected request')), /重新填写|修改地址/);
});

test('DeepSeek selectively exports and imports with a secret-free preview', async t => {
  const source = await setup(t), dest = await setup(t);
  await source.manager.save(a); await source.manager.save(b);
  const bundle = await source.transfer.exportBundle([source.manager.store.profiles[1].id]);
  assert.equal(bundle.profiles.length, 1);
  assert.equal(bundle.profiles[0].name, b.name);
  const preview = dest.transfer.preview(JSON.stringify(bundle));
  assert.ok(!JSON.stringify(preview).includes(b.key));
  await dest.transfer.apply({ token: preview.token, indices: [0], duplicates: 'skip' });
  await dest.manager.switchTo(dest.manager.store.profiles[0].id);
  assert.equal(JSON.parse(await fs.readFile(dest.manager.configPath)).api_key, b.key);
});

test('state reports configError for malformed config.json', async t => {
  const { manager } = await setup(t);
  await fs.writeFile(manager.configPath, '{not json');
  const state = await manager.state();
  assert.ok(state.configError.length > 0);
  assert.deepEqual(state.current, { url: '', model: '' });
});