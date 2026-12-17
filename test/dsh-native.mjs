import { _electron as electron } from 'playwright';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import YAML from 'yaml';
import { fixture } from './fixtures/dsh-profile.mjs';

const source = path.resolve(import.meta.dirname, '..');
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'switchboard-native-'));
const home = path.join(root, 'home'), data = path.join(root, 'data'), dsh = path.join(root, 'dsh');
const profile = path.join(dsh, 'profiles/desktop'), bundle = path.join(profile, 'node_modules/@fixture/base');
await fs.mkdir(bundle, { recursive: true });
await fs.mkdir(home, { recursive: true });
await fs.writeFile(path.join(profile, 'package.json'), JSON.stringify({ dsh: { profile: { bundles: ['@fixture/base'] } } }));
await fs.writeFile(path.join(bundle, 'package.json'), JSON.stringify({ dsh: { bundle: { patch: './cordis.patch.yml' } } }));
await fs.writeFile(path.join(bundle, 'cordis.patch.yml'), YAML.stringify([{ insert: YAML.parse(fixture.patch) }]));
await fs.writeFile(path.join(profile, 'cordis.patch.yml'), fixture.patch);
await fs.writeFile(path.join(dsh, '.credentials.yaml'), fixture.credentials);
const errorFile = path.join(root, 'native-error.txt'), entry = path.join(root, 'entry.cjs');
await fs.writeFile(entry,
  "const {dialog}=require('electron');\n" +
  "dialog.showErrorBox=(_title,message)=>require('node:fs').writeFileSync(" + JSON.stringify(errorFile) + ",message);\n" +
  "const credentials=require(" + JSON.stringify(path.join(source, 'desktop/agy-credentials.cjs')) + ");\n" +
  "credentials.AgyCredentials.prototype.invoke=async op=>({ok:true,owner:'fixture-owner',entry:null});\n" +
  "require(" + JSON.stringify(path.join(source, 'desktop/dsh-install.cjs')) + ").dshRuntimeRoots=async()=>[];\n" +
  "require(" + JSON.stringify(path.join(source, 'desktop/main.cjs')) + ");\n");
const env = { ...process.env, CODEX_MANAGER_TEST_DATA: data, CODEX_MANAGER_TEST_HOME: path.join(root, 'codex'),
  CODEX_HOME: path.join(root, 'codex'), DSH_HOME: dsh, DSH_PROFILE: 'desktop', CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
  GEMINI_CLI_HOME: home, USERPROFILE: home, LOCALAPPDATA: path.join(root, 'local'), APPDATA: path.join(root, 'roaming'),
  API_SWITCHBOARD_VPN_FIXTURE: '1' };
for (const key of Object.keys(env)) if (['path', 'electron_run_as_node', 'openai_api_key', 'openai_base_url'].includes(key.toLowerCase())) delete env[key];
env.Path = process.env.SystemRoot + '\\System32;' + process.env.SystemRoot + '\\System32\\WindowsPowerShell\\v1.0;' + process.env.SystemRoot;
let app;
try {
  // This workstation's Chromium runtime exits before JS when its binary is in
  // the non-ASCII source path. The identical runtime starts from this temp path.
  const runtime = path.join(root, 'runtime');
  await fs.cp(path.join(source, 'node_modules/electron/dist'), runtime, { recursive: true });
  app = await electron.launch({ executablePath: path.join(runtime, 'electron.exe'), args: [entry, '--startup'], env, timeout: 30000 });
  const page = await app.firstWindow({ timeout: 20000 }), errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.waitForFunction(() => typeof window.codexManager?.request === 'function');
  const request = (route, input = {}) => page.evaluate(async ({route,input}) => window.codexManager.request(route,input), {route,input});
  for (const client of ['codex', 'claude', 'dsh']) {
    const state = await request('state', {client});
    assert.ok(!state.error, state.error);
    assert.ok(path.resolve(state.configDir).startsWith(root + path.sep));
  }
  const saved = await request('save', {client:'dsh',name:'Native DSH',url:'https://native.example/anthropic',model:'native-model',key:'fake-native-key'});
  assert.equal(saved.ok,true);
  let state = await request('state',{client:'dsh'}), id=state.profiles[0].id;
  assert.equal((await request('switch',{client:'dsh',id})).ok,true);
  state=await request('state',{client:'dsh'});
  assert.equal(state.profiles[0].active,true);assert.equal(state.monitor,null);
  assert.ok((await request('monitor',{client:'dsh',enabled:true})).error);
  assert.equal((await request('restore',{client:'dsh'})).ok,true);
  assert.ok((await request('switch-official',{client:'dsh'})).error);
  assert.ok((await request('switch-official',{client:'claude'})).error);
  const api={client:'codex',name:'Native Codex',url:'https://native-codex.example/v1',model:'native-codex',key:'fake-native-codex-key',effort:'high',adapter:'none'};
  assert.equal((await request('save',api)).ok,true);
  const codexState=await request('state',{client:'codex'});
  assert.equal((await request('switch',{client:'codex',id:codexState.profiles[0].id})).ok,true);
  const configFile = path.join(root,'codex','config.toml');
  const originalConfig = await fs.readFile(configFile,'utf8');
  await fs.writeFile(configFile,originalConfig.replace('native-codex"', 'different-model"'));
  await page.evaluate(() => document.getElementById('health-open').click());
  await page.waitForFunction(() => document.querySelectorAll('.health-line').length === 6, null, { timeout: 12000 });
  assert.equal(await page.locator('#health-fix').isVisible(),true,await page.locator('#health-panel').innerText());
  assert.ok(!(await page.locator('#health-panel').innerText()).includes('fake-native'));
  await page.evaluate(() => document.getElementById('health-fix').click());
  await page.waitForFunction(() => document.getElementById('health-summary').textContent.includes('已修复 1'),null,{ timeout:12000 });
  assert.ok(!(await fs.readFile(configFile,'utf8')).includes('different-model'));
  await page.evaluate(() => document.getElementById('health-close').click());
  const history = await request('history-list',{client:'codex'});
  assert.ok(history.rows.length);
  assert.deepEqual(Object.keys(history.rows[0]).sort(), ['id','kind','time']);
  assert.ok(Array.isArray((await request('frequent-targets')).rows));
  assert.equal((await request('switch-official',{client:'codex'})).ok,true);
  state=await request('state',{client:'codex'});
  assert.equal(state.current.official,true);
  assert.ok(!JSON.stringify(state).includes('fake-native-codex-key'));
  assert.deepEqual(errors,[]);
  console.log('PASS: hidden native Electron app, sandboxed preload IPC, DSH save/switch/undo, Codex official mode and client guards; all homes isolated, OS credentials mocked, no VPN or Codex restarted.');
} catch (error) {
  const message=await fs.readFile(errorFile,'utf8').catch(()=>'');
  if(message) console.error('Native fixture startup:',message);
  throw error;
} finally {
  await app?.close();
  assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir())+path.sep));
  await fs.rm(root,{recursive:true,force:true});
}
