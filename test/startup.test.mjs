import test from 'node:test';
import assert from 'node:assert/strict';
import { createStartup, isStartup, shouldConnect } from '../desktop/startup.cjs';

function fixture() {
  const executable = 'C:\\便携 tools\\Switchboard.exe', name = 'ApiSwitchboardVpn';
  const rows = [], writes = [], queries = [];
  const app = {
    getLoginItemSettings(options) {
      queries.push(options);
      return { openAtLogin: false, executableWillLaunchAtLogin: rows.some(row => row.enabled), launchItems: rows };
    },
    setLoginItemSettings(options) {
      writes.push(options);
      for (let index = rows.length - 1; index >= 0; index--)
        if (rows[index].name === options.name && rows[index].scope === 'user') rows.splice(index, 1);
      if (options.openAtLogin) rows.push({ name: options.name, path: options.path, args: options.args, enabled: options.enabled, scope: 'user' });
    },
  };
  return { app, rows, writes, queries, service: createStartup({ app, executable, exists: () => true,
    isLegacy: () => rows.some(row => row.name === name && row.scope === 'user' && !row.args.length) }), executable, name };
}
test('named startup registration uses launchItems, quoted lookup and explicit Windows approval', () => {
  const { service, executable, queries, writes } = fixture();
  assert.equal(service.state().enabled, false);
  assert.deepEqual(service.set(true), { supported: true, enabled: true, registered: true, blocked: false });
  assert.equal(queries.at(-1).path, '"' + executable + '"');
  assert.deepEqual(writes[0], { name: 'ApiSwitchboardVpn', path: executable, args: ['--startup'], openAtLogin: true, enabled: true });
  assert.equal(service.set(false).registered, false);
});

test('enabled legacy registration migrates to background arguments; disabled and foreign entries remain untouched', () => {
  const { rows, service, executable, name, writes } = fixture();
  rows.push({ name, path: executable, args: [], scope: 'user', enabled: false });
  service.upgrade(); assert.equal(writes.length, 0);
  rows[0].enabled = true; service.upgrade();
  assert.deepEqual(writes[0].args, ['--startup']);
  service.upgrade(); assert.equal(writes.length, 1);
});

test('startup VPN preference is independent of manual auto-connect and requires configured data', () => {
  assert.equal(isStartup(['app.exe', '--startup']), true);
  assert.equal(isStartup(['C:\\--startup.exe']), false);
  assert.equal(shouldConnect(true, {}, { AutoConnect: false }, true), true);
  assert.equal(shouldConnect(true, { startupConnectVpn: false }, { AutoConnect: true }, true), false);
  assert.equal(shouldConnect(false, { startupConnectVpn: true }, { AutoConnect: false }, true), false);
  assert.equal(shouldConnect(false, {}, { AutoConnect: true }, true), true);
  assert.equal(shouldConnect(true, {}, {}, false), false);
});
test('other applications, copies, arguments and machine entries never masquerade as our registration', () => {
  const { rows, service, executable, name } = fixture();
  const base = { name, path: executable, args: [], scope: 'user', enabled: true };
  rows.push({ ...base, name: 'Other' }, { ...base, path: 'C:\\other.exe' }, { ...base, args: ['--other'] }, { ...base, scope: 'machine' });
  assert.equal(service.state().registered, false);
  rows.push({ ...base, path: executable.toUpperCase(), enabled: false });
  assert.equal(service.state().blocked, true);
  assert.equal(service.set(true).enabled, true);
  assert.equal(rows.filter(row => row.name === 'Other').length, 1);
});
test('failed persistence and unreadable state surface a safe error instead of apparent success', () => {
  const { app, service } = fixture();
  app.setLoginItemSettings = () => {};
  assert.throws(() => service.set(true), /未保存/);
  app.getLoginItemSettings = () => { throw new Error('private registry content'); };
  assert.ok(service.state().error);
  assert.ok(!JSON.stringify(service.state()).includes('private registry content'));
  assert.throws(() => service.set(false), /未保存/);
  assert.throws(() => service.set('yes'), /无效/);
});
test('unpacked or missing executables cannot register a temporary runtime', () => {
  for (const executable of [undefined, 'relative.exe', 'C:\\bad"file.exe']) {
    const service = createStartup({ app: {}, executable, exists: () => true });
    assert.equal(service.state().supported, false);
    assert.throws(() => service.set(true), /便携/);
  }
  assert.equal(createStartup({ app: {}, executable: 'C:\\missing.exe', exists: () => false }).state().supported, false);
});
