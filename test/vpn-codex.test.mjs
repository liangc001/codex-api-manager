import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openVpnCodex } from '../desktop/vpn-client.cjs';

const ready = { phase: 'connected', connected: true, requestedRegion: 'US', mode: 'system', proxyPort: 10839 };
const options = { region: 'US', mode: 'system' };
const relay = 'http://127.0.0.1:10839';
function setup(target, states = [ready]) {
  const calls = [], launches = [];
  const vpn = { call: async (op, data) => {
    calls.push([op, data]);
    return states.length > 1 ? states.shift() : states[0];
  } };
  const restarter = { probe: async () => launches.length ? { running: true, relay } : target, restart: async (...args) => launches.push(args) };
  return { calls, launches, run: confirm => openVpnCodex(vpn, options, restarter, confirm, () => false) };
}

test('VPN launch cancellation leaves running Codex and network unchanged', async () => {
  const t = setup({ running: true }, [{}]);
  assert.deepEqual(await t.run(() => false), { canceled: true });
  assert.equal(t.calls.length, 1);
  assert.equal(t.launches.length, 0);
});
test('VPN launcher reuses an existing proxied process', async () => {
  const t = setup({ running: true, relay });
  assert.match((await t.run(assert.fail)).notice, /已通过当前/);
  assert.equal(t.launches.length, 0);
});
test('VPN launch waits for selected region and rechecks before restarting', async () => {
  const target = { running: true, startedAt: 123 };
  const t = setup(target, [{}, { busy: true }, ready]);
  await t.run(() => true);
  assert.deepEqual(t.calls[1], ['connect', options]);
  assert.deepEqual(t.launches, [[target, { proxy: relay }]]);
});
test('VPN launcher never falls back to direct on loss or failed activation', async () => {
  for (const states of [[ready, {}], [{}, { error: '接管失败' }], [{}, { ...ready, requestedRegion: 'DE' }]]) {
    const t = setup({ running: false }, states);
    await assert.rejects(t.run(assert.fail));
    assert.equal(t.launches.length, 0);
  }
});
