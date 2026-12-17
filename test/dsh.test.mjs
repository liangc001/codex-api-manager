import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import YAML from 'yaml';
import { DshManager, dshProfile, normalizeDshUrl } from '../dsh.mjs';
import { readDshConnection, parseYaml } from '../dsh-yaml.mjs';
import { fileDigest } from '../file-transactions.mjs';
import { portableCodec } from '../portable.mjs';
import { TransferService } from '../transfer.mjs';
import { fixture } from './fixtures/dsh-profile.mjs';

test('SSH targets persist encrypted and cannot reuse keys on changed destinations', async t => {
  const { manager, reload } = await setup(t);
  const input = { name: 'research', alias: 'fixturejump', host: '192.0.2.4', port: 18081, localPort: 49003,
    model: 'fixture-model', key: 'fixture-secret' };
  await manager.saveTunnel(input);
  const [row] = await manager.tunnels();
  assert.equal(row.alias, input.alias);
  assert.equal(row.key, undefined);
  await assert.rejects(manager.saveTunnel(input), /端口/);
  await assert.rejects(manager.saveTunnel({ ...row, alias: 'other' }), /Key/);
  await assert.rejects(manager.saveTunnel({ ...input, alias: '-F' }), /别名/);
  await manager.saveTunnel({ ...row, name: 'renamed' });
  assert.equal(await manager.readKey(row.id), input.key);
  const saved = await (await reload()).tunnels();
  assert.equal(saved[0].name, 'renamed');
  assert.ok(!(await fs.readFile(manager.storePath, 'utf8')).includes(input.alias));
  assert.ok(!JSON.stringify(saved).includes(input.key));
  assert.equal((await manager.tunnels()).length, 1);
});

const a = { name: 'Fixture A', url: 'https://a.example/anthropic', model: 'fixture-a', key: 'fake-key-a' };
test('parallel DSH calls share one tunnel, reconnect on next request and never replay a POST', async t => {
  const { openForward } = await import('../dsh-ssh.mjs');
  let calls = 0, starts = 0, alive = false, stopped = false;
  const upstream = http.createServer((req, res) => {
    calls++;
    assert.equal(req.headers['x-api-key'], a.key);
    if (req.method === 'POST') { req.socket.destroy(); return; }
    res.end('ok');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  const temp = http.createServer();
  await new Promise(resolve => temp.listen(0, '127.0.0.1', resolve));
  const localPort = temp.address().port;
  await new Promise(resolve => temp.close(resolve));
  const p = { id: 'ssh-test', url: 'http://127.0.0.1:' + localPort + '/v1' };
  const forward = await openForward(p, a.key, { localPort, host: '192.0.2.1', port: 8080, alias: 'fixture' },
    async (_, signal) => {
      starts++;
      signal.addEventListener('abort', () => { stopped = true; });
      await new Promise(resolve => setTimeout(resolve, 25));
      alive = true;
      return { port: upstream.address().port, alive: () => alive };
    });
  t.after(() => forward.close());
  const headers = { 'x-api-key': forward.token };
  const list = () => fetch(p.url + '/models', { headers }).then(r => r.text());
  assert.deepEqual(await Promise.all([list(), list()]), ['ok', 'ok']);
  assert.equal(starts, 1);
  assert.equal((await fetch(p.url + '/messages', { method: 'POST', headers })).status, 502);
  assert.equal(calls, 3);
  alive = false;
  assert.equal(await list(), 'ok');
  assert.equal(starts, 2);
  forward.close();
  assert.ok(stopped);
});
const b = { name: 'Fixture B', url: 'https://b.example/v1', model: 'fixture-b', key: 'fake-key-b' };
test('SSH binding refuses occupied ports and only accepts local credentials; restart and switch clean up', async t => {
  const { manager, reload } = await setup(t);
  await manager.save(a);
  await manager.save(b);
  const [normal, ssh] = manager.store.profiles;
  const busy = http.createServer();
  await new Promise(resolve => busy.listen(0, '127.0.0.1', resolve));
  const localPort = busy.address().port;
  ssh.url = 'http://127.0.0.1:' + localPort + '/v1';
  ssh.encryptedSsh = await manager.codec.encrypt(JSON.stringify({ localPort, host: '192.0.2.1', port: 18081, alias: 'fixture' }));
  await manager.persist();
  const before = await manager.transaction.snapshot();
  try { await assert.rejects(manager.switchTo(ssh.id), /端口/); }
  finally { await new Promise(resolve => busy.close(resolve)); }
  assert.deepEqual(await manager.transaction.snapshot(), before);
  const { localToken } = await import('../dsh-ssh.mjs');
  await manager.applyProfile(ssh, localToken(ssh, b.key));
  const next = await reload();
  t.after(() => next.forward?.close());
  assert.equal(next.forward.id, ssh.id);
  assert.equal((await fetch(ssh.url + '/models')).status, 401);
  assert.equal((await fetch(ssh.url + '/other', { headers: { 'x-api-key': next.forward.token } })).status, 404);
  const state = await next.state();
  assert.ok(state.profiles[1].active);
  assert.ok(!JSON.stringify(state).includes(ssh.encryptedSsh));
  await assert.rejects(new TransferService(next).exportBundle([ssh.id]), /SSH/);
  await next.switchTo(normal.id);
  assert.ok(!next.forward);
});
async function setup(t, { patch = fixture.patch, credentials = fixture.credentials, base = fixture.patch, bundles = true } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'switchboard-dsh-'));
  t.after(async () => {
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    await fs.rm(root, { recursive: true, force: true });
  });
  const dataDir = path.join(root, 'data'), dshHome = path.join(root, 'dsh'), codec = await portableCodec(dataDir);
  const manager = new DshManager({ dataDir, dshHome, profile: 'desktop', codec });
  await fs.mkdir(path.dirname(manager.configPath), { recursive: true });
  if (bundles) {
    const dir = path.join(path.dirname(manager.configPath), 'node_modules', '@fixture', 'base');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(path.dirname(manager.configPath), 'package.json'), JSON.stringify({ dsh: { profile: { bundles: ['@fixture/base'] } } }));
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ dsh: { bundle: { patch: './cordis.patch.yml' } } }));
    await fs.writeFile(path.join(dir, 'cordis.patch.yml'), YAML.stringify([{ insert: YAML.parse(base) }]));
  }
  for (const [file, raw] of [[manager.configPath, patch], [manager.credentialsPath, credentials]]) if (raw !== null) await fs.writeFile(file, raw);
  await manager.init();
  return { root, manager, reload: async () => { const next = new DshManager({ dataDir, dshHome, profile: 'desktop', codec }); await next.init(); return next; } };
}
const connection = async m => (await m.readDocs()).connection;

test('DSH URL normalization preserves namespaces; invalid capabilities and paths are rejected', () => {
  assert.equal(normalizeDshUrl('https://a.example/anthropic/'), 'https://a.example/anthropic/v1');
  assert.equal(normalizeDshUrl('https://a.example/custom/v1'), 'https://a.example/custom/v1');
  assert.throws(() => normalizeDshUrl('http://a.example'));
  for (const bad of [{ maxTokens: -1 }, { contextWindow: Infinity }, { inputModalities: ['unknown'] }, { reasoningEffort: 'unknown' }]) assert.throws(() => dshProfile({ ...a, ...bad }));
  assert.throws(() => new DshManager({ profile: '../outside' }));
});

test('import, switch, active detection and undo preserve unrelated settings, models and credentials', async t => {
  const { manager } = await setup(t);
  await manager.importCurrent(); await manager.save(a); await manager.save(b);
  const original = await manager.transaction.snapshot();
  const id = manager.store.profiles.find(p => p.name === a.name).id;
  const selected = manager.store.profiles.find(p => p.name === b.name).id;
  await manager.switchTo(id);
  const switched = await connection(manager);
  assert.equal(switched.baseURL, normalizeDshUrl(a.url)); assert.equal(switched.key, a.key);
  assert.equal(switched.model, a.model);
  assert.ok(switched.models.some(m => m.id === 'old-model'));
  assert.match(switched.credentialRef, /^API_SWITCHBOARD_DSH_/);
  const raw = await fs.readFile(manager.credentialsPath, 'utf8');
  const credentials = YAML.parse(raw);
  assert.equal(credentials.refs.DEEPSEEK_API_KEY, 'fake-old-key');
  assert.equal(credentials.records['client-connection/browser-session'].payload.secret, 'fake-browser-grant');
  assert.match(await fs.readFile(manager.configPath, 'utf8'), /preserve this comment/);
  assert.equal((await manager.state()).profiles.find(p => p.id === id).active, true);
  const first = await manager.transaction.snapshot();
  await manager.switchTo(selected); await manager.restore();
  assert.deepEqual(await manager.transaction.snapshot(), first);
  assert.ok(!JSON.stringify(await manager.state()).includes(a.key));
  assert.ok(!(await fs.readFile(manager.storePath, 'utf8')).includes(a.key));
  // The first backup, including the full original credential document, is encrypted.
  const backups = await fs.readdir(path.join(manager.dataDir, 'backups'));
  for (const file of backups) assert.ok(!(await fs.readFile(path.join(manager.dataDir, 'backups', file), 'utf8')).includes('fake-old-key'));
  assert.notDeepEqual(original, first);
});

test('custom credential references and shared secrets are read correctly and preserved during switch', async t => {
  const patch = fixture.patch.replace('baseURL:', 'apiKeyEnv: CUSTOM_DSH_KEY\n    baseURL:') + '- insert:\n    - id: other-plugin\n      config:\n        tokenEnv: CUSTOM_DSH_KEY\n';
  const credentials = fixture.credentials + '  CUSTOM_DSH_KEY: fake-custom-key\n';
  const { manager } = await setup(t, { patch, credentials });
  assert.equal((await connection(manager)).key, 'fake-custom-key');
  await manager.importCurrent(); assert.equal(await manager.readKey(manager.store.profiles[0].id), 'fake-custom-key');
  await manager.save(a); await manager.switchTo(manager.store.profiles.find(p => p.name === a.name).id);
  assert.equal((await connection(manager)).key, a.key);
  const creds = YAML.parse(await fs.readFile(manager.credentialsPath, 'utf8'));
  assert.equal(creds.refs.CUSTOM_DSH_KEY, 'fake-custom-key');
  assert.equal(creds.refs.DEEPSEEK_API_KEY, 'fake-old-key');
});

test('base configuration and overlays with custom entry IDs compose without rewriting the base', async t => {
  const base = fixture.patch.replaceAll('llm-deepseek', 'llm-renamed').replace("dsh-llm-renamed-api-key", "dsh-llm-deepseek-api-key").replaceAll('agent-default-model', 'agent-renamed').replace("dsh-agent-renamed", "dsh-agent-default-model");
  const { manager } = await setup(t, { base, patch: '- id: llm-renamed\n  config:\n    baseURL: https://overlay.example/v1\n' });
  assert.equal((await connection(manager)).baseURL, 'https://overlay.example/v1');
  await manager.save(a); await manager.switchTo(manager.store.profiles[0].id);
  assert.equal((await connection(manager)).key, a.key);
  const bundled = path.join(path.dirname(manager.configPath), 'node_modules/@fixture/base/cordis.patch.yml');
  assert.deepEqual(YAML.parse(await fs.readFile(bundled, 'utf8'))[0].insert, YAML.parse(base));
  assert.ok(YAML.parse(await fs.readFile(manager.configPath, 'utf8')).some(row => row.id === 'agent-renamed'));
});

test('unsupported provider, ambiguous adapter and invalid credentials block writes without leaking source lines', async t => {
  for (const config of [
    { patch: fixture.patch.replace('provider: deepseek-official', 'provider: another-provider') },
    { patch: fixture.patch + "- id: second\n  name: '@deepseek-ai/dsh-llm-deepseek-api-key'\n  config: {}\n" },
    { credentials: 'version: 9\nrefs: {}\n' },
    { credentials: 'version: 1\nrefs: [fake-secret-invalid\n' },
  ]) {
    const { manager } = await setup(t, config), before = await manager.transaction.snapshot();
    await manager.save(a);
    await assert.rejects(manager.switchTo(manager.store.profiles[0].id));
    const state = await manager.state();
    assert.ok(state.configError); assert.ok(!state.configError.includes('fake-secret-invalid'));
    assert.deepEqual(await manager.transaction.snapshot(), before);
  }
});

test('missing credentials are not silently recreated; a genuinely empty DSH state remains usable', async t => {
  const { manager } = await setup(t, { credentials: null });
  await manager.save(a);
  await assert.rejects(manager.switchTo(manager.store.profiles[0].id), /凭据库/);
  assert.equal(await fs.stat(manager.credentialsPath).then(() => true, () => false), false);
  const empty = await setup(t, { patch: null, credentials: null, bundles: false });
  assert.deepEqual((await empty.manager.state()).conflicts, []);
  await empty.manager.save(a);
  await assert.rejects(empty.manager.switchTo(empty.manager.store.profiles[0].id), /找不到/);
});

for (const failure of ['first', 'second', 'store']) test('transaction restores the complete pair after ' + failure + ' failure', async t => {
  const { manager } = await setup(t), before = await manager.transaction.snapshot();
  await manager.save(a);
  if (failure === 'store') manager.persist = async () => { throw new Error('injected persistence failure'); };
  else {
    const original = manager.transaction.writeFile.bind(manager.transaction);
    let failed = false;
    manager.transaction.writeFile = async (index, text) => {
      if (!failed && index === (failure === 'first' ? 0 : 1)) { failed = true; throw new Error('injected write failure'); }
      return original(index, text);
    };
  }
  await assert.rejects(manager.switchTo(manager.store.profiles[0].id), /injected/);
  assert.deepEqual(await manager.transaction.snapshot(), before);
  assert.equal(manager.store.lastBackup, null);
  assert.equal(await fs.stat(manager.transaction.journal).then(() => true, () => false), false);
});

test('a store error after its durable commit does not roll back successfully switched files', async t => {
  const { manager } = await setup(t);
  await manager.save(a);
  const persist = manager.persist.bind(manager);
  manager.persist = async () => { await persist(); throw new Error('late store failure'); };
  await manager.switchTo(manager.store.profiles[0].id);
  assert.equal((await connection(manager)).key, a.key);
  assert.equal((await manager.state()).canRestore, true);
});

async function plant(manager, before, after) {
  const journal = { version: 1, id: crypto.randomUUID(), scope: manager.transaction.scope, before, after: after.map(fileDigest) };
  await manager.transaction.writeJournal(journal); return journal;
}

test('startup restores an interrupted partial switch and an interrupted undo', async t => {
  for (const undo of [false, true]) {
    const { manager, reload } = await setup(t);
    if (undo) { await manager.save(a); await manager.switchTo(manager.store.profiles[0].id); }
    const before = await manager.transaction.snapshot(), after = [...before];
    after[0] = before[0] + '# interrupted\n'; after[1] = before[1] + '# interrupted\n';
    await plant(manager, before, after); await fs.writeFile(manager.configPath, after[0]);
    const next = await reload();
    assert.deepEqual(await next.transaction.snapshot(), before);
    assert.equal(next.transaction.status.resolved, true);
    if (undo) assert.equal((await next.state()).canRestore, true);
  }
});

test('a committed journal left during cleanup is finalized without reverting the active account', async t => {
  const { manager, reload } = await setup(t);
  const before = await manager.transaction.snapshot(), after = [...before];
  after[0] += '# committed\n'; after[1] += '# committed\n';
  const journal = await plant(manager, before, after);
  await fs.writeFile(manager.configPath, after[0]); await fs.writeFile(manager.credentialsPath, after[1]);
  manager.store.transactionCommits = { dsh: journal.id }; await manager.persist();
  const next = await reload();
  assert.deepEqual(await next.transaction.snapshot(), after);
  assert.equal(await fs.stat(next.transaction.journal).then(() => true, () => false), false);
});

test('external changes block recovery and further switching; a corrupt journal is never ignored', async t => {
  const { manager, reload } = await setup(t);
  const before = await manager.transaction.snapshot(), after = [...before];
  after[0] += '# ours\n';
  await plant(manager, before, after);
  await fs.writeFile(manager.configPath, after[0]); await fs.writeFile(manager.credentialsPath, before[1] + '# external\n');
  const snapshot = await manager.transaction.snapshot(), next = await reload();
  assert.equal(next.transaction.status.resolved, false);
  await next.save(a);
  await assert.rejects(next.switchTo(next.store.profiles[0].id));
  assert.deepEqual(await next.transaction.snapshot(), snapshot);
  await fs.writeFile(next.transaction.journal, 'invalid encrypted journal');
  const corrupt = await reload(); assert.equal(corrupt.transaction.status.resolved, false);
});

test('cross-instance lock prevents overlapping writes; external edits block normal undo', async t => {
  const { manager, reload } = await setup(t);
  await manager.save(a);
  const release = await manager.transaction.acquire();
  try {
    await assert.rejects(manager.switchTo(manager.store.profiles[0].id), /另一个/);
    const other = await reload(); assert.equal(other.transaction.status.resolved, false);
  } finally { await release(); }
  await manager.switchTo(manager.store.profiles[0].id);
  await fs.appendFile(manager.configPath, '# external\n');
  await assert.rejects(manager.restore(), /其他程序/);
});

test('model discovery uses the editor endpoint/key and the installed DSH origin/models rule', async t => {
  const { manager } = await setup(t);
  await manager.save(a); const id = manager.store.profiles[0].id;
  const models = await manager.listModels({ id, url: a.url }, async (url, options) => {
    assert.equal(url, 'https://a.example/models');
    assert.equal(options.headers['x-api-key'], a.key);
    assert.equal(options.headers['anthropic-version'], '2023-06-01');
    assert.equal(options.redirect, 'manual');
    return Response.json({ data: [{ id: 'available-model' }, { id: 'available-model' }, { id: a.key }] });
  });
  assert.deepEqual(models, ['available-model']);
  await assert.rejects(manager.listModels({ id, url: b.url }, () => assert.fail('must not send old key')), /重新填写/);
  const edited = await manager.listModels({ id, url: b.url, key: b.key }, async (url, options) => {
    assert.equal(url, 'https://b.example/models'); assert.equal(options.headers['x-api-key'], b.key);
    return Response.json({ data: [{ id: b.model }] });
  });
  assert.deepEqual(edited, [b.model]);
});

test('models are not replaced by local data on 401/404/redirect/oversize/timeout, and can be cancelled', async t => {
  const { manager } = await setup(t);
  for (const status of [401, 403, 404, 302]) {
    await assert.rejects(manager.listModels(a, async () => new Response('fake-private-upstream', { status })), error => !error.message.includes('fake-private-upstream'));
  }
  await assert.rejects(manager.listModels(a, async () => new Response(' '.repeat(1024 * 1024 + 1))), /过大/);
  await assert.rejects(manager.listModels(a, async () => { throw new DOMException('fake-timeout', 'TimeoutError'); }), /超时/);
  let started;
  const ready = new Promise(resolve => started = resolve);
  const running = manager.listModels(a, async (url, options) => {
    started();
    return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }));
  });
  await ready; manager.cancelModels(); await assert.rejects(running, /取消/);
});

test('a local simulated upstream validates actual model-list HTTP headers and Messages request bodies', async t => {
  const requests = [];
  const upstream = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    requests.push({ url: req.url, headers: req.headers, body: body ? JSON.parse(body) : null });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(req.method === 'GET' ? { data: [{ id: a.model }] } : { type: 'message', content: [{ type: 'text', text: 'fixture response' }] }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(async () => { upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)); });
  const { manager } = await setup(t); await manager.save(a);
  const fetcher = (url, options) => fetch('http://127.0.0.1:' + upstream.address().port + new URL(url).pathname, options);
  await manager.listModels(a, fetcher);
  assert.equal((await manager.testConnection(manager.store.profiles[0].id, fetcher)).kind, 'ok');
  assert.equal(requests[0].url, '/models');
  assert.equal(requests[1].url, '/anthropic/v1/messages');
  assert.equal(requests[1].headers['x-api-key'], a.key);
  assert.deepEqual(requests[1].body.messages, [{ role: 'user', content: '你好' }]);
  assert.ok(!Object.hasOwn(requests[1].body, 'input'));
});

test('Messages SSE success and failures are classified without upstream secrets', async t => {
  const { manager } = await setup(t); await manager.save(a); const id = manager.store.profiles[0].id;
  const ok = await manager.testConnection(id, async () => new Response('data: {"type":"message_start"}\n\ndata: {"type":"message_stop"}\n\n', { headers: { 'content-type': 'text/event-stream' } }));
  assert.equal(ok.kind, 'ok');
  for (const status of [401, 404]) {
    const result = await manager.testConnection(id, async () => Response.json({ error: { message: a.key } }, { status }));
    assert.equal(result.status, 'error'); assert.ok(!JSON.stringify(result).includes(a.key));
  }
});

test('selective export/import includes keys and model capabilities but excludes keys from preview', async t => {
  const source = await setup(t), dest = await setup(t);
  const transfer = m => new TransferService(m, null, { format: 'dsh-api-manager', validate: dshProfile,
    serialize: ({ name, url, model, contextWindow, maxTokens, reasoningEffort, inputModalities }) => ({ name, url, model, contextWindow, maxTokens, reasoningEffort, inputModalities }) });
  await source.manager.save({ ...a, contextWindow: 32768, maxTokens: 4096, reasoningEffort: 'high', inputModalities: ['text'] });
  await source.manager.save(b);
  const bundle = await transfer(source.manager).exportBundle([source.manager.store.profiles[0].id]);
  assert.equal(bundle.profiles.length, 1); assert.equal(bundle.profiles[0].key, a.key);
  const target = transfer(dest.manager), preview = target.preview(JSON.stringify(bundle));
  assert.ok(!JSON.stringify(preview).includes(a.key));
  await target.apply({ token: preview.token, indices: [0], duplicates: 'skip' });
  assert.equal(dest.manager.store.profiles[0].maxTokens, 4096);
  await dest.manager.switchTo(dest.manager.store.profiles[0].id);
  assert.equal((await connection(dest.manager)).key, a.key);
});
