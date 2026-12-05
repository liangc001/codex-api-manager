import { _electron as electron } from 'playwright';
import electronPath from 'electron';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';

const packaged = process.argv[2] === '--packaged' ? path.resolve(process.argv[3]) : null;
const cores = !packaged && process.argv[2], password = process.env.API_SWITCHBOARD_QA_UNLOCK_PASSWORD;
if (!password) throw new Error('Supply the isolated QA startup password.');
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'switchboard-tray-startup-'));
let app;
const visible = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some(w => w.isVisible()));
async function until(check) {
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) { const result = await check(); if (result) return result; await new Promise(resolve => setTimeout(resolve, 50)); }
  throw new Error('Isolated background startup did not settle');
}
async function prepare(name, access = false) {
  const folder = path.join(root, name), data = path.join(folder, 'data'); await fs.mkdir(data, { recursive: true });
  await fs.writeFile(path.join(data, 'settings.json'), JSON.stringify({ startupConnectVpn: false }));
  const env = { ...process.env, CODEX_HOME: path.join(folder, 'codex'), CLAUDE_CONFIG_DIR: path.join(folder, 'claude'),
    CODEX_MANAGER_TEST_DATA: data, PORTABLE_EXECUTABLE_DIR: folder, API_SWITCHBOARD_VPN_FIXTURE: '1',
    API_SWITCHBOARD_REQUIRE_ACCESS: access ? '1' : '0' };
  delete env.ELECTRON_RUN_AS_NODE; delete env.API_SWITCHBOARD_QA_UNLOCK_PASSWORD;
  if (packaged) { env.PORTABLE_EXECUTABLE_FILE = path.join(folder, 'fixture.exe'); await fs.writeFile(env.PORTABLE_EXECUTABLE_FILE, 'MZsynthetic'); }
  return { folder, data, env };
}
async function start(context, startup = true) {
  const args = [...(packaged ? [] : ['.']), ...(startup ? ['--startup'] : [])];
  app = await electron.launch({ ...(packaged ? { executablePath: packaged } : {}), args, env: context.env });
  return app.firstWindow();
}
async function duplicate(context, startup) {
  await new Promise((resolve, reject) => {
    const child = spawn(packaged || electronPath, [...(packaged ? [] : ['.']), ...(startup ? ['--startup'] : [])],
      { env: context.env, windowsHide: true, stdio: 'ignore' });
    const timer = setTimeout(() => { child.kill(); reject(new Error('Duplicate fixture did not exit')); }, 15000);
    child.once('error', reject); child.once('exit', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error('Duplicate fixture exited incorrectly')); });
  });
}
async function stop() { await app?.close(); app = null; }
try {
  if (!packaged) {
    const context = await prepare('unlocked'); const page = await start(context);
    await page.locator('#count').waitFor({ state: 'attached' }); await page.waitForTimeout(200);
    assert.equal(await visible(), false);
    await duplicate(context, true); assert.equal(await visible(), false);
    await duplicate(context, false); await until(visible);
    await app.evaluate(({ app, Tray, dialog }) => {
      const original = Tray.prototype.setContextMenu;
      Tray.prototype.setContextMenu = function (menu) { app.trayQA = menu; return original.call(this, menu); };
      app.closeDialogs = 0; dialog.showMessageBox = async () => { app.closeDialogs++; return { response: 1 }; };
    });
    await page.evaluate(async () => {
      await api('save', { name: 'Fixture', url: 'https://fixture.invalid/v1', key: 'synthetic-tray-key', model: 'fixture', effort: 'high', adapter: 'none' });
      const state = await api('state'); await api('switch', { id: state.profiles[0].id }); await api('monitor', { enabled: true });
    });
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    assert.equal(await visible(), false); assert.equal(await app.evaluate(({ app }) => app.closeDialogs), 0);
    assert.equal((await page.evaluate(() => api('metrics'))).enabled, true);
    await app.evaluate(({ app }) => app.trayQA.items.find(i => i.label === '打开主窗口').click());
    await until(visible);
    const closed = app.waitForEvent('close');
    await app.evaluate(({ app }) => app.trayQA.items.find(i => i.label === '退出').click());
    await closed; app = null;
    assert.ok(!(await fs.readFile(path.join(context.folder, 'codex/config.toml'), 'utf8')).includes('127.0.0.1'));
  }

  const secure = await prepare('secure', true);
  const locked = await start(secure); await locked.locator('#unlock-form').waitFor({ state: 'attached' });
  await locked.waitForTimeout(200); assert.equal(await visible(), false);
  assert.equal(await app.evaluate(({ ipcMain }) => ipcMain._invokeHandlers.has('manager:request')), false);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  assert.equal(await visible(), false);
  await duplicate(secure, true); assert.equal(await visible(), false);
  await duplicate(secure, false); await until(visible);
  await locked.locator('#startup-password').fill(password); await locked.locator('#unlock-submit').click();
  const unlocked = await until(async () => app.windows().find(p => /\/index\.html$/.test(p.url())));
  await unlocked.locator('#count').waitFor({ state: 'attached' });
  await until(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some(w => /\/index\.html$/.test(w.webContents.getURL()) && w.isVisible())
    && !BrowserWindow.getAllWindows().some(w => /\/unlock\.html$/.test(w.webContents.getURL()))));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => /\/index\.html$/.test(w.webContents.getURL())).close());
  assert.equal(await visible(), false); await stop();
  const remembered = await start(secure); await remembered.locator('#count').waitFor({ state: 'attached' });
  await remembered.waitForTimeout(200); assert.equal(await visible(), false);
  assert.equal(await app.evaluate(({ ipcMain }) => ipcMain._invokeHandlers.has('access:unlock')), false);
  await stop();
  const manual = await start(secure, false); await manual.locator('#count').waitFor({ state: 'attached' }); await until(visible);
  await stop();

  if (cores && !packaged) {
    const context = await prepare('vpn'); const home = path.join(context.data, 'vpn');
    execFileSync(path.resolve('vpn/artifacts/fixture/Switchboard.Vpn.exe'), ['--make-fixture', home], { windowsHide: true, stdio: 'ignore' });
    await fs.mkdir(path.join(home, 'cores'));
    for (const name of ['mihomo.exe', 'sing-box.exe']) await fs.copyFile(path.join(cores, name), path.join(home, 'cores', name));
    await fs.writeFile(path.join(home, 'data/preferences.json'), JSON.stringify({ LastMode: 'app', LastRegion: 'US', AutoConnect: false }));
    await fs.writeFile(path.join(context.data, 'settings.json'), JSON.stringify({ startupConnectVpn: true }));
    let base;
    for (let attempt = 0; attempt < 40; attempt++) {
      const trial = 44000 + Math.floor(Math.random() * 350) * 12, servers = [];
      try {
        for (let i = 0; i < 11; i++) { const server = net.createServer(); await new Promise((resolve, reject) => { server.once('error', reject); server.listen(trial + i, '127.0.0.1', resolve); }); servers.push(server); }
        base = trial; break;
      } catch {} finally { await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve)))); }
    }
    assert.ok(base); context.env.API_SWITCHBOARD_VPN_TEST_BASE = String(base); context.env.API_SWITCHBOARD_VPN_TEST_RELAY = String(base + 10);
    const page = await start(context); await page.locator('#count').waitFor({ state: 'attached' });
    const status = await until(async () => { const s = (await page.evaluate(() => window.codexManager.request('vpn-overview'))).result; return s.connected && !s.busy && s.country === 'US' ? s : null; });
    assert.equal(await visible(), false);
    assert.equal(status.country, 'US'); assert.equal(status.mode, 'app'); assert.equal(status.autoConnect, false);
    await stop();
    const listener = net.createServer(); await new Promise((resolve, reject) => { listener.once('error', reject); listener.listen(base + 10, '127.0.0.1', resolve); });
    await new Promise(resolve => listener.close(resolve));
  }
  console.log('Background startup passed: no window flash, silent close, duplicate startup stays hidden, manual open restores, locked login stays in tray, remembered login, explicit exit cleanup' + (cores && !packaged ? ', actual isolated VPN auto-connect and port cleanup.' : '.'));
} finally { await stop(); await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); }
