import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import install from '../desktop/codex-install.cjs';
async function fixture(t, options = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-install-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const bytes = Buffer.alloc(12000); bytes.write('MZ');
  const calls = [];
  const service = new install.CodexInstaller({ directory, detect: async () => ({ installed: false }),
    fetcher: async (url, init) => { calls.push(['fetch', url, init]); return new Response(bytes, { headers: { 'content-length': bytes.length } }); },
    verify: async file => { calls.push(['verify', file]); }, launch: async (file, env) => { calls.push(['launch', file, env]); },
    environment: async () => ({ HTTPS_PROXY: 'http://127.0.0.1:10839' }), ...options });
  return { service, calls, directory, bytes };
}
test('installation uses the fixed official URL, validates before execution, deduplicates and verifies completion', async t => {
  let installed = false;
  const { service, calls } = await fixture(t, { detect: async () => ({ installed, version: '1.2.3' }) });
  await Promise.all([service.start(), service.start()]); await service.task;
  assert.equal(service.status().phase, 'awaiting'); assert.equal(service.status().installed, false);
  assert.deepEqual(calls.map(c => c[0]), ['fetch', 'verify', 'launch']);
  assert.equal(calls[0][1], install.OFFICIAL_INSTALLER);
  assert.equal(calls[0][2].redirect, 'error'); assert.equal(calls[0][2].credentials, 'omit');
  assert.deepEqual(calls[2][2], { HTTPS_PROXY: 'http://127.0.0.1:10839' });
  await service.start(); assert.equal(calls.length, 3);
  installed = true; assert.equal((await service.check(true)).phase, 'ready');
  assert.equal(service.status().version, '1.2.3'); await service.start(); assert.equal(calls.length, 3);
});
test('bad signature, unsafe redirect, truncated file and network error never execute or expose raw errors', async t => {
  for (const scenario of ['signature', 'redirect', 'truncated', 'network']) {
    let launched = false;
    const options = { launch: async () => { launched = true; } };
    if (scenario === 'signature') options.verify = async () => { throw new Error('signature fixture private secret'); };
    if (scenario === 'redirect') options.fetcher = async () => new Response(null, { status: 302, headers: { location: 'https://untrusted.invalid/' } });
    if (scenario === 'truncated') options.fetcher = async () => new Response('MZ', { headers: { 'content-length': '20000' } });
    if (scenario === 'network') options.fetcher = async () => { throw new Error('private secret upstream'); };
    const { service, directory } = await fixture(t, options);
    await service.start(); await service.task;
    assert.equal(launched, false); assert.equal(service.status().phase, 'error');
    assert.ok(!service.status().message.includes('secret'));
    assert.deepEqual(await fs.readdir(directory), []);
  }
});
test('installed and unknown states do not reinstall; failed detection supports retry', async t => {
  let fail = true;
  const { service, calls } = await fixture(t, { detect: async () => { if (fail) throw new Error('private error'); return { installed: true }; } });
  await service.start(); assert.equal(service.status().installed, null); assert.equal(calls.length, 0);
  fail = false; await service.check(true); assert.equal(service.status().installed, true);
  await service.start(); assert.equal(calls.length, 0);
});
test('Windows signature check rejects an unsigned executable without launching it', { skip: process.platform !== 'win32' }, async t => {
  const { directory, bytes } = await fixture(t);
  const file = path.join(directory, 'unsigned.exe'); await fs.writeFile(file, bytes);
  await assert.rejects(install.verifyInstaller(file), /签名校验未通过/);
});
