import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { digest, brokerRuntime, managedFiles, brokerLaunch, installedRuntime } from '../desktop/broker-runtime.cjs';
import { VpnClient } from '../desktop/vpn-client.cjs';

test('managed broker verifies its dependencies, launches through .NET 8 and retains standalone fallback', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'broker-host-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const cache = path.join(dir, 'cache');
  const fallback = async () => 'standalone.exe';
  assert.equal(await brokerLaunch(dir, cache, {}, fallback, installedRuntime(dir))(), 'standalone.exe');
  const runtime = path.join(dir, 'dotnet', 'shared', 'Microsoft.NETCore.App', '8.0.16');
  await fs.mkdir(runtime, { recursive: true });
  await fs.writeFile(path.join(runtime, 'coreclr.dll'), '');
  const host = path.join(dir, 'dotnet', 'dotnet.exe');
  await fs.writeFile(host, '');
  assert.equal(installedRuntime(dir), null);
  const fxr = path.join(dir, 'dotnet', 'host', 'fxr', '8.0.16');
  await fs.mkdir(fxr, { recursive: true });
  await fs.writeFile(path.join(fxr, 'hostfxr.dll'), '');
  assert.equal(installedRuntime(dir), null);
  for (const file of ['hostpolicy.dll', 'System.Private.CoreLib.dll', 'Microsoft.NETCore.App.deps.json'])
    await fs.writeFile(path.join(runtime, file), '');
  assert.equal(installedRuntime(dir), host);
  const hashes = {};
  for (const name of managedFiles) {
    await fs.writeFile(path.join(dir, name), name);
    hashes[name] = await digest(path.join(dir, name));
  }
  const resolve = brokerLaunch(dir, cache, hashes, fallback, host);
  const { entry } = await resolve();
  const client = new VpnClient({ home: dir, resolveExecutable: resolve, launch(exe, args, options) {
    assert.equal(exe, host);
    assert.deepEqual(args.slice(0, 2), [entry, '--serve']);
    assert.equal(options.cwd, path.dirname(entry));
    throw Object.assign(new Error(), {code:'EACCES'});
  } });
  await assert.rejects(client.call('status'), /EACCES/);
  for (const folder of [dir, path.dirname(entry)]) await fs.writeFile(path.join(folder, 'YamlDotNet.dll'), 'changed');
  await assert.rejects(resolve(), {code:'INTEGRITY'});
});

test('verified broker survives TEMP cleanup and refuses corrupted copies', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'broker-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'source');
  await fs.writeFile(source, 'fixture');
  const resolve = brokerRuntime(source, path.join(dir, 'cache'), await digest(source));
  const [a,b] = await Promise.all([resolve(),resolve()]);
  assert.equal(a,b);
  await fs.unlink(source);
  assert.equal(await resolve(),a);
  await fs.writeFile(a,'corrupt');
  await assert.rejects(resolve(), {code:'ENOENT'});
  await fs.writeFile(source,'bad');
  await assert.rejects(resolve(), {code:'INTEGRITY'});
  await fs.writeFile(source,'fixture');
  assert.equal(await fs.readFile(await resolve(),'utf8'),'fixture');
});

test('VPN launch errors distinguish missing resources from permission failures without exposing paths', async () => {
  const client = new VpnClient({ executable: 'fixture.exe', home: '.', launch() {
    throw Object.assign(new Error('sensitive-path'), { code:'EACCES' });
  } });
  await assert.rejects(client.call('status'), e => /权限.*EACCES/.test(e.message) && !e.message.includes('sensitive-path'));
  client.launch = () => {
    const child = new EventEmitter();
    queueMicrotask(() => child.emit('error', { code:'ENOENT' }));
    return child;
  };
  await assert.rejects(client.call('status'), /找不到.*ENOENT/);
  assert.equal(client.child,null);
});
