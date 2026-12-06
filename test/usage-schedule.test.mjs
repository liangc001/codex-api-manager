import test from 'node:test';
import assert from 'node:assert/strict';
import { UsageSchedule } from '../usage-schedule.mjs';
import { Manager } from '../core.mjs';

test('refresh runs once per interval, never overlaps, and disabling aborts the active round', async () => {
  const timers = new Map();
  let sequence = 0, active, finish;
  const schedule = new UsageSchedule(signal => {
    active = signal;
    return new Promise(resolve => { finish = resolve; });
  }, {
    setTimer: (callback, delay) => {
      const id = ++sequence;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimer: id => timers.delete(id),
  });
  assert.equal(timers.size, 0);
  schedule.configure(15);
  schedule.configure(15);
  assert.equal(timers.size, 1);
  const [id, { callback, delay }] = [...timers][0];
  assert.equal(delay, 15 * 60_000);
  timers.delete(id);
  const first = callback();
  await Promise.resolve();
  schedule.configure(5);
  assert.equal(active.aborted, true);
  assert.equal(timers.size, 0);
  finish();
  await first;
  assert.equal([...timers.values()][0].delay, 5 * 60_000);
  await schedule.stop();
  assert.equal(timers.size, 0);
});

test('background quota cannot overwrite a profile edited during a request or a successful result on temporary failure', async () => {
  const manager = new Manager({ codec: { decrypt: async () => 'fixture-key' } });
  const initial = { id: 'fixture', encryptedKey: 'enc', url: 'https://example.invalid/v1', adapter: 'sub2api', usage: { status: 'ok', remaining: 10 } };
  manager.store = { profiles: [initial] };
  let writes = 0;
  manager.persist = async () => { writes++; };
  const signal = new AbortController().signal;
  assert.equal(await manager.refreshInBackground(initial, async () => new Response('', { status: 503 }), signal), false);
  assert.equal(manager.store.profiles[0], initial);
  assert.equal(await manager.refreshInBackground(initial, async () => {
    await manager.exclusive(() => { manager.store.profiles = [{ ...initial, name: 'edited' }]; });
    return Response.json({ remaining: 20 });
  }, signal), false);
  assert.equal(manager.store.profiles[0].name, 'edited');
  assert.equal(writes, 0);
  assert.equal(await manager.refreshInBackground(manager.store.profiles[0], async () => Response.json({ remaining: 20 }), signal), true);
  assert.equal(manager.store.profiles[0].usage.remaining, 20);
  assert.equal(writes, 1);
});

test('manual quota refresh cancels the background request for the same profile', async () => {
  const manager = new Manager({ codec: { decrypt: async () => 'fixture-key' } });
  const profile = { id: 'fixture', encryptedKey: 'enc', url: 'https://example.invalid/v1', adapter: 'sub2api' };
  manager.store = { profiles: [profile] };
  manager.persist = async () => {};
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  const background = manager.refreshInBackground(profile, (_url, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    markStarted(signal);
  }), new AbortController().signal);
  const signal = await started;
  await manager.exclusive(() => manager.refresh(profile.id, async () => Response.json({ remaining: 42 })));
  assert.equal(signal.aborted, true);
  assert.equal(await background, false);
  assert.equal(manager.store.profiles[0].usage.remaining, 42);
});
