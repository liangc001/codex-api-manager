import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import restarter from '../desktop/restart-codex.cjs';

test('restart only accepts the current local VPN HTTP endpoint', () => {
  const target = { executable: 'C:\\fixture\\Codex.exe' };
  assert.equal(restarter.restartInput(target).proxy, null);
  assert.equal(restarter.restartInput(target, { proxy: 'http://127.0.0.1:10839' }).proxy, 'http://127.0.0.1:10839');
  for (const proxy of ['https://example.com/', 'http://127.0.0.1:0', 'http://127.0.0.1:65536',
    'http://127.0.0.1:10839 --execute', 'http://user:pass@127.0.0.1:10839', 'http://localhost:10839', 10839])
    assert.throws(() => restarter.restartInput(target, { proxy }), /代理地址无效/);
});

test('Windows restart launches with proxy environment and Chromium flags instead of Explorer activation', { skip: process.platform !== 'win32' }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'switchboard-restart-proxy-'));
  const executable = path.join(root, 'ProxyFixture.exe'), receipt = path.join(root, 'receipt.txt');
  const env = { ...process.env, SWITCHBOARD_RESTART_FIXTURE_EXE: executable, SWITCHBOARD_RESTART_FIXTURE_OUTPUT: receipt };
  const run = promisify(execFile);
  // A synthetic local application only records its arguments/environment and waits.
  // Resolve only this executable inside the otherwise unchanged production script.
  const source = `using System; using System.IO; using System.Diagnostics; using System.Threading;
public class ProxyFixture { public static void Main(string[] args) {
 var lines = new string[] { Process.GetCurrentProcess().Id.ToString(), Environment.GetEnvironmentVariable("HTTP_PROXY"),
 Environment.GetEnvironmentVariable("HTTPS_PROXY"), Environment.GetEnvironmentVariable("ALL_PROXY"), Environment.GetEnvironmentVariable("NO_PROXY"), string.Join("|", args) };
 File.WriteAllLines(Environment.GetEnvironmentVariable("SWITCHBOARD_RESTART_FIXTURE_OUTPUT"), lines);
 Thread.Sleep(30000);
} }`;
  let fixturePid;
  try {
    const compile = `$source=[Console]::In.ReadToEnd(); Add-Type -TypeDefinition $source -OutputAssembly $env:SWITCHBOARD_RESTART_FIXTURE_EXE -OutputType ConsoleApplication`;
    const compiler = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(compile, 'utf16le').toString('base64')], { env, windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
    compiler.stderr.resume(); compiler.stdin.end(source);
    await new Promise((resolve, reject) => { compiler.once('error', reject); compiler.once('exit', code => code ? reject(new Error('Fixture compilation failed')) : resolve()); });
    const code = await fs.readFile(new URL('../desktop/restart-codex.cjs', import.meta.url), 'utf8');
    const module = { exports: {} }, require = createRequire(import.meta.url), taskbarPids = [];
    vm.runInNewContext(code, { module, Buffer, setTimeout, clearTimeout, process: { resourcesPath: root }, __dirname: root,
      require: name => name === 'node:fs' ? { existsSync: () => true } : name === 'node:child_process' ? {
      spawn: (command, args, options) => {
        if (args[0] === '--codex-taskbar') {
          taskbarPids.push(Number(args[1]));
          return { on() {}, unref() {} };
        }
        const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
        const patched = script.replace('$target = Find-Codex', "$target = @{ executable = $env:SWITCHBOARD_RESTART_FIXTURE_EXE; appId = 'fixture!app' }");
        assert.notEqual(patched, script);
        return spawn(command, [...args.slice(0, -1), Buffer.from(patched, 'utf16le').toString('base64')], { ...options, env });
      },
    } : require(name) });
    const startedAt = Date.now();
    const result = await module.exports.restart({ executable }, { proxy: 'http://127.0.0.1:10839' });
    const elapsedMs = Date.now() - startedAt;
    assert.equal(result.restarted, true);
    assert.ok(elapsedMs < 15000, `restart waited for the launched app to exit (${elapsedMs}ms)`);
    const lines = (await fs.readFile(receipt, 'utf8')).trim().split(/\r?\n/);
    fixturePid = Number(lines[0]);
    process.kill(fixturePid, 0);
    const detected = await module.exports.probe();
    assert.equal(detected.running, true);
    assert.equal(detected.relay, 'http://127.0.0.1:10839');
    await assert.rejects(module.exports.restart({ executable, running: false }, { proxy: detected.relay }), /已在运行/);
    process.kill(fixturePid, 0);
    assert.deepEqual(taskbarPids, [fixturePid]);
    assert.deepEqual(lines.slice(1, 4), Array(3).fill('http://127.0.0.1:10839'));
    assert.equal(lines[4], 'localhost,127.0.0.1,::1');
    assert.equal(lines[5], '--proxy-server=http://127.0.0.1:10839|--proxy-bypass-list=localhost;127.0.0.1;[::1]');
  } finally {
    if (!fixturePid) {
      try { fixturePid = Number((await fs.readFile(receipt, 'utf8')).split(/\r?\n/)[0]); } catch {}
    }
    if (Number.isInteger(fixturePid) && fixturePid > 0) {
      const cleanup = '$ProgressPreference="SilentlyContinue"; $p=Get-Process -Id '+fixturePid+' -ErrorAction SilentlyContinue; if($p -and $p.Path -eq $env:SWITCHBOARD_RESTART_FIXTURE_EXE){ Stop-Process -Id $p.Id -Force }; exit 0';
      await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(cleanup, 'utf16le').toString('base64')], { env, windowsHide: true });
    }
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
});
