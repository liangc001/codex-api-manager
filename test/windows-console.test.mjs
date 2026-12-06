import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import consoleLauncher from '../desktop/windows-console.cjs';

const run = promisify(execFile);
const source = String.raw`
using System;using System.IO;using System.Linq;using System.Threading;using System.Collections.Generic;using System.Web.Script.Serialization;using System.Runtime.InteropServices;
class Probe {
 [DllImport("kernel32.dll")]static extern IntPtr GetStdHandle(int type);
 [DllImport("kernel32.dll")]static extern bool GetConsoleMode(IntPtr value,out uint mode);
 [DllImport("kernel32.dll")]static extern IntPtr GetConsoleWindow();
 [DllImport("user32.dll")]static extern bool ShowWindow(IntPtr value,int mode);
 [DllImport("user32.dll")]static extern bool IsWindowVisible(IntPtr value);
 static int Main(string[] args){
  uint a,b;bool input=GetConsoleMode(GetStdHandle(-10),out a),output=GetConsoleMode(GetStdHandle(-11),out b);
  var report=new Dictionary<string,object>{{"input",input},{"output",output},{"args",args.Skip(2).ToArray()},
    {"proxy",Environment.GetEnvironmentVariable("HTTPS_PROXY")},{"visible",IsWindowVisible(GetConsoleWindow())}};
  File.WriteAllText(args[0],new JavaScriptSerializer().Serialize(report));
  var window=GetConsoleWindow();if(window!=IntPtr.Zero)ShowWindow(window,0);
  if(args[1]=="wait") { var deadline=DateTime.UtcNow.AddSeconds(3);while(DateTime.UtcNow<deadline)Thread.Sleep(50); }
  if(args[1]=="fail") { Thread.Sleep(500);return 7; }
  return input&&output?0:3;
 }
}`;

async function fixture(action) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-console-native-'));
  const file = path.join(root, '路径 with spaces', 'probe.exe'), cs = path.join(root, 'Probe.cs');
  await fs.mkdir(path.dirname(file)); await fs.writeFile(cs, source);
  await run(path.join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),
    ['/nologo', '/target:exe', '/reference:System.Web.Extensions.dll', '/out:' + file, cs], { windowsHide: true });
  const children = [];
  const start = (args, options = {}) => {
    const child = consoleLauncher.openWindowsConsole(file, args, { cwd: root, env: { ...process.env, HTTPS_PROXY: 'http://127.0.0.1:10838' }, ...options });
    child.on('error', () => {}); children.push(child);
    const timer = setTimeout(() => child.kill(), 15000); timer.unref(); child.once('exit', () => clearTimeout(timer));
    return child;
  };
  try { await action({ root, file, start }); }
  finally {
    for (const child of children) if (child.pid && !child.hasExited()) {
      child.kill();
      const deadline = Date.now() + 4000;
      while (!child.hasExited() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
    }
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
async function report(file) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const value = await fs.readFile(file, 'utf8').catch(() => null);
    if (value) { try { return JSON.parse(value); } catch {} }
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  throw new Error('Native console probe did not report readiness');
}

test('native Windows console fixes ignored handles and preserves literal Unicode/JSON arguments and proxy environment', { skip: process.platform !== 'win32' }, () => fixture(async ({ root, file, start }) => {
  const oldReport = path.join(root, 'old.json');
  const old = spawn(file, [oldReport, 'exit'], { detached: true, stdio: 'ignore', windowsHide: false });
  assert.equal((await once(old, 'exit'))[0], 3);
  const oldResult = await report(oldReport);
  assert.equal(oldResult.input, false); assert.equal(oldResult.output, false);
  const output = path.join(root, 'new.json');
  const literal = ['acp', '--login', '', '{"modelProvider":""}', '空格 与 Unicode', 'C:\\folder with spaces\\', 'a\\"b', '& echo unexecuted > should-not-exist.txt'];
  const child = start([output, 'exit', ...literal], { cancelOnOwnerExit: true });
  const closed = once(child, 'exit'); await once(child, 'spawn');
  assert.equal((await closed)[0], 0);
  const result = await report(output);
  assert.equal(result.input, true); assert.equal(result.output, true); assert.deepEqual(result.args, literal);
  assert.equal(result.visible, true);
  assert.equal(result.proxy, 'http://127.0.0.1:10838');
  await assert.rejects(fs.stat(path.join(root, 'should-not-exist.txt')), { code: 'ENOENT' });
}));

test('cancel and owner exit terminate only the new login process, while a normal console survives owner exit', { skip: process.platform !== 'win32' }, () => fixture(async ({ root, start }) => {
  const login = start([path.join(root, 'login.json'), 'wait'], { cancelOnOwnerExit: true });
  await once(login, 'spawn'); await report(path.join(root, 'login.json'));
  const closed = once(login, 'exit'); assert.equal(login.kill(), true); assert.equal((await closed)[0], 1);
  const lostOwner = start([path.join(root, 'lost.json'), 'wait'], { cancelOnOwnerExit: true });
  await once(lostOwner, 'spawn'); await report(path.join(root, 'lost.json'));
  const ownerClosed = once(lostOwner, 'exit'); lostOwner.release(); assert.equal((await ownerClosed)[0], 1);
  const failed = start([path.join(root, 'failed.json'), 'fail'], { cancelOnOwnerExit: true });
  assert.equal((await once(failed, 'exit'))[0], 7);
  const normal = start([path.join(root, 'normal.json'), 'wait']);
  await once(normal, 'spawn'); await report(path.join(root, 'normal.json'));
  const released = once(normal, 'error'); normal.release(); await released;
  assert.equal(normal.hasExited(), false);
}));
