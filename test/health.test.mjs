import { test } from 'node:test';
import assert from 'node:assert/strict';
import { healthReport, repairHealth } from '../health.mjs';

function fixture() {
  const state = { profiles: [{ id: 'one', url: 'https://private.invalid', active: true }],
    current: { url: 'https://private.invalid', connectionRevision: 'revision', needsProfileSync: true } };
  const exclusive = fn => fn();
  const idle = { exclusive, state: async () => ({ current: {}, profiles: [] }) };
  const changes = [];
  return { state, changes, managers: {
    codex: { exclusive, state: async () => state, switchTo: async id => changes.push(id) },
    claude: idle, dsh: { ...idle, transaction: {} }
  }, monitors: {}, installation: async () => ({ installed: true }), vpnStatus: async () => ({}),
  agy: { exclusive, state: async () => ({ currentEmail: 'private.invalid' }) } };
}

test('report is local and redacted; stale plans, conflicting env and multiple profiles prevent sync', async () => {
  const context = fixture();
  const report = await healthReport(context);
  assert.equal(report.length, 6);
  assert.equal(report[0].fix, 'sync');
  assert.equal(context.changes.length, 0);
  assert.ok(!JSON.stringify(report).includes('private.invalid'));
  context.state.current.connectionRevision = 'changed';
  assert.deepEqual(await repairHealth(context, [report[0]]), []);
  context.state.current.connectionRevision = 'revision';
  context.state.conflicts = ['OPENAI_BASE_URL'];
  assert.deepEqual(await repairHealth(context, [report[0]]), []);
  context.state.conflicts = [];
  context.state.profiles.push({ ...context.state.profiles[0], id: 'two' });
  assert.deepEqual(await repairHealth(context, [report[0]]), []);
  assert.deepEqual(context.changes, []);
});

test('Claude loopback matches only a live monitor, errors do not suppress other checks', async () => {
  const context = fixture();
  context.managers.claude.state = async () => ({ current: { localEndpoint: 'http://127.0.0.1:3333' }, profiles: [{ id: 'a' }] });
  context.monitors.claude = { enabled: true, server: { listening: true }, localUrl: 'http://127.0.0.1:3333/v1', profile: { id: 'a' } };
  context.vpnStatus = async () => { throw new Error('sensitive'); };
  const rows = await healthReport(context);
  assert.equal(rows[1].status, 'ok');
  assert.equal(rows.at(-1).status, 'warn');
  assert.ok(!JSON.stringify(rows).includes('sensitive'));
  context.monitors.claude.server.listening = false;
  assert.equal((await healthReport(context))[1].status, 'warn');
});

test('DSH only offers recovery with supported journals and retries an owned SSH listener', async () => {
  const ctx = fixture(), m = ctx.managers.dsh;
  m.transaction.status = { resolved: false };
  m.legacyRecovery = true;
  assert.equal((await healthReport(ctx))[2].fix, undefined);
  m.legacyRecovery = false;
  m.retryRecovery = async () => { m.transaction.status.resolved = true; };
  assert.deepEqual(await repairHealth(ctx, [{ fix: 'recover' }]), ['recover']);
  m.store = { profiles: [{ id: 'local', encryptedSsh: 'redacted' }] };
  m.state = async () => ({ current: { url: 'http://127.0.0.1:3333/v1' }, profiles: [] });
  m.readDocs = async () => ({ connection: {} });
  m.forwardProfile = async () => m.store.profiles[0];
  m.withForward = async (p, fn, commit) => { assert.equal(commit, true); ctx.changes.push(p.id); };
  assert.deepEqual(await repairHealth(ctx, [(await healthReport(ctx))[2]]), ['ssh']);
  assert.deepEqual(ctx.changes, ['local']);
});
