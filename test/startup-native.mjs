import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import electron from 'electron';
import assert from 'node:assert/strict';

// Register only a unique synthetic entry, never the live app or VPN.
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'switchboard startup 中文-'));
const name = 'ApiSwitchboardStartupQA-' + path.basename(root).split('-').at(-1);
const executable = path.join(root, 'portable fixture.exe');
const script = path.join(root, 'native.cjs');
const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
try {
  await fs.writeFile(executable, 'MZsynthetic');
  await fs.writeFile(script, `const {app}=require('electron');
const assert=require('node:assert/strict');
app.setPath('userData',${JSON.stringify(path.join(root, 'cache'))});
const {createStartup}=require(${JSON.stringify(path.resolve('desktop/startup.cjs'))});
app.whenReady().then(()=>{
const service=createStartup({app,executable:${JSON.stringify(executable)},name:${JSON.stringify(name)}});
try {
assert.equal(service.state().registered,false);
assert.equal(service.set(true).enabled,true);
app.setLoginItemSettings({name:${JSON.stringify(name)},path:${JSON.stringify(executable)},args:[],openAtLogin:true,enabled:true});
assert.equal(service.upgrade().enabled,true);
const raw=require('node:child_process').execFileSync('reg.exe',['query','HKCU\\\\Software\\\\Microsoft\\\\Windows\\\\CurrentVersion\\\\Run','/v',${JSON.stringify(name)}],{windowsHide:true}).toString('latin1');
assert.match(raw,/--startup/);
app.setLoginItemSettings({name:${JSON.stringify(name)},path:${JSON.stringify(executable)},args:[],openAtLogin:true,enabled:false});
assert.equal(service.state().blocked,true);
assert.equal(service.set(true).enabled,true);
assert.equal(service.set(false).registered,false);
console.log('Native Windows startup passed: named entry, Chinese/spaced path, enable, disabled-by-Windows recovery, disable.');
} catch(error) { console.error(error.message);process.exitCode=1; }
finally { app.setLoginItemSettings({name:${JSON.stringify(name)},path:${JSON.stringify(executable)},args:[],openAtLogin:false});app.quit(); }
});`);
  const result = await promisify(execFile)(electron, [script], { env, timeout: 30000, windowsHide: true });
  assert.match(result.stdout, /Native Windows startup passed/, result.stderr);
  console.log(result.stdout.trim());
} finally {
  for (const key of ['Software\\Microsoft\\Windows\\CurrentVersion\\Run', 'Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run']) {
    await promisify(execFile)('reg.exe', ['delete', 'HKCU\\' + key, '/v', name, '/f'], { windowsHide: true }).catch(() => {});
  }
  await fs.rm(root, { recursive: true, force: true });
}
