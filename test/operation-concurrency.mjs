import { _electron as electron } from 'playwright';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { managerWindow } from './desktop-unlock.mjs';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'switchboard-concurrent-ui-'));
const env = { ...process.env, CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
  CODEX_MANAGER_TEST_DATA: path.join(root, 'data'), PORTABLE_EXECUTABLE_DIR: root, API_SWITCHBOARD_VPN_FIXTURE: '1' };
const executable = process.argv[2] && path.resolve(process.argv[2]), password = env.API_SWITCHBOARD_QA_UNLOCK_PASSWORD;
if (executable) env.PORTABLE_EXECUTABLE_FILE = executable;
delete env.ELECTRON_RUN_AS_NODE; delete env.API_SWITCHBOARD_QA_UNLOCK_PASSWORD;
let app;
async function until(check) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 20)); }
  throw new Error('Isolated operation did not settle');
}
try {
  app = await electron.launch({ ...(executable ? { executablePath: executable, args: [] } : { args: ['.'] }), env });
  const page = await managerWindow(app, password), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.locator('#close-guide').click();
  await app.evaluate(({ app, dialog }, root) => {
    const req = process.mainModule.require, base = app.getAppPath(), fs = req('node:fs');
    const { Manager } = req(base + '/core.mjs'), { Updater } = req(base + '/updater.mjs');
    const { VpnClient } = req(base + '/desktop/vpn-client.cjs');
    const { CodexInstaller } = req(base + '/desktop/codex-install.cjs');
    const restart = req(base + '/desktop/restart-codex.cjs');
    app.operationQA = { refreshes: 0, restartStarted: false, blockRestart: true, cancels: 0, vpn: false };
    Manager.prototype.refresh = async function (id) {
      app.operationQA.refreshes++;
      const profile = this.store.profiles.find(p => p.id === id);
      profile.usage = { status: 'ok', remaining: 12, used: 1, unit: 'USD', checkedAt: Date.now() };
      return profile.usage;
    };
    dialog.showMessageBox = async () => ({ response: 1 });
    restart.probe = async () => ({ executable: 'C:\\fixture\\Codex.exe', running: true });
    restart.restart = async () => {
      app.operationQA.restartStarted = true;
      if (app.operationQA.blockRestart) await new Promise(resolve => { app.operationQA.releaseRestart = resolve; });
      app.operationQA.restartStarted = false; return { restarted: true };
    };
    CodexInstaller.prototype.check = async () => ({ installed: true, phase: 'ready', message: '已安装' });
    VpnClient.prototype.proxyUrl = async () => null;
    VpnClient.prototype.call = async function (op) {
      if (op === 'shutdown') { this.child = null; return null; }
      this.child = {};
      if (op === 'connect') app.operationQA.vpn = true;
      if (op === 'disconnect') app.operationQA.vpn = false;
      return { version: 1, imported: true, connected: app.operationQA.vpn, busy: false,
        phase: app.operationQA.vpn ? 'connected' : 'disconnected', preferredMode: 'system', mode: 'system',
        regions: [{ code: 'auto', label: '自动选择' }] };
    };
    const originalCheck = Updater.prototype.check;
    Updater.prototype.check = async function () {
      const bytes = Buffer.from('synthetic-update-executable-never-launched');
      const digest = req('node:crypto').createHash('sha256').update(bytes).digest('hex');
      this.target = root + '/update-target.exe';
      if (!fs.existsSync(this.target)) fs.writeFileSync(this.target, 'original-fixture-executable');
      this.status.canInstall = true;
      this.fetcher = async url => url.includes('api.github.com') ? Response.json({ tag_name: 'v9.0.0', assets: [{
        name: 'Codex-API-Manager.exe', state: 'uploaded', size: bytes.length, digest: 'sha256:' + digest,
        browser_download_url: 'https://github.com/liangc001/codex-api-manager/releases/download/v9.0.0/Codex-API-Manager.exe',
      }] }) : new Response(new ReadableStream({ start(controller) { controller.enqueue(bytes.subarray(0, 5)); },
        cancel() { app.operationQA.cancels++; } }));
      return originalCheck.call(this);
    };
  }, root);
  await page.evaluate(async () => {
    for (const name of ['Alpha', 'Beta']) await api('save', { name, url: 'https://fixture.example.invalid/v1',
      key: 'synthetic-' + name, model: 'fixture', effort: 'high', adapter: 'auto' });
    const first = (await api('state')).profiles[0]; await api('switch', { id: first.id }); await load();
  });
  await page.locator('#restart-codex').click();
  await until(() => app.evaluate(({ app }) => app.operationQA.restartStarted));
  assert.equal(await page.locator('#restart-codex').isDisabled(), true);
  assert.equal(await page.evaluate(() => document.body.classList.contains('busy')), false);
  await page.locator('.profile').filter({ has: page.getByRole('heading', { name: 'Alpha', exact: true }) }).getByRole('button', { name: '刷新此 API 用量' }).click();
  await until(() => app.evaluate(({ app }) => app.operationQA.refreshes === 1));
  await page.waitForFunction(() => !document.body.classList.contains('busy'));
  assert.equal(await app.evaluate(({ app }) => app.operationQA.restartStarted), true, 'Usage completed before restart was released');
  await page.locator('.profile').filter({ has: page.getByRole('heading', { name: 'Beta', exact: true }) }).locator('.switch-button').click();
  await page.waitForFunction(() => !document.body.classList.contains('busy'));
  await app.evaluate(({ app }) => app.operationQA.releaseRestart());
  await page.waitForFunction(() => !restartPending);
  assert.equal(await page.locator('#restart-reminder').isVisible(), true, 'A concurrent API switch must retain its restart reminder');
  await page.locator('#notice').filter({ hasText: '重启期间 API 已变化' }).waitFor();
  await app.evaluate(({ app }) => { app.operationQA.blockRestart = false; });
  await page.locator('#restart-now').click();
  await page.waitForFunction(() => !restartPending && document.querySelector('#restart-reminder').hidden);

  await page.locator('#interface-toggle').click();
  await page.waitForFunction(() => document.body.dataset.interface === 'simple');
  await app.evaluate(({ app }) => { app.operationQA.blockRestart = true; });
  await page.locator('#simple-start').click();
  await until(() => app.evaluate(({ app }) => app.operationQA.restartStarted));
  await page.locator('#interface-toggle').click();
  await page.waitForFunction(() => document.body.dataset.interface === 'full');
  await page.locator('.profile').filter({ has: page.getByRole('heading', { name: 'Beta', exact: true }) }).getByRole('button', { name: '刷新此 API 用量' }).click();
  await until(() => app.evaluate(({ app }) => app.operationQA.refreshes === 2));
  await app.evaluate(({ app }) => app.operationQA.releaseRestart());
  await page.waitForFunction(() => !restartPending);

  await page.locator('#settings').click(); await page.locator('#check-update').click();
  await page.locator('#update-banner').waitFor(); await page.locator('#close-settings').click();
  await page.locator('#install-update').click(); await page.locator('#cancel-update').waitFor();
  assert.equal(await page.evaluate(() => document.body.classList.contains('busy')), false);
  await page.locator('#refresh-all').click();
  await page.locator('#usage-all').check(); await page.locator('#submit-usage').click();
  await page.waitForFunction(() => !document.body.classList.contains('busy'));
  assert.equal(await app.evaluate(({ app }) => app.operationQA.refreshes), 4);
  await page.evaluate(async () => { await api('vpn-status'); });
  await page.locator('#vpn-connect').click();
  await until(() => app.evaluate(({ app }) => app.operationQA.vpn));
  await page.locator('#cancel-update').click();
  await page.waitForFunction(() => updateState.phase === 'available' && !updateActionPending);
  assert.equal(await page.locator('#install-update').isEnabled(), true);
  assert.equal(await app.evaluate(({ app }) => app.operationQA.cancels), 1);
  assert.equal(await app.evaluate(({ app }) => app.operationQA.vpn), true, 'Cancel update must preserve VPN');
  assert.deepEqual(await fs.readdir(path.join(root, 'data/cache/updates')), []);
  assert.equal(await fs.readFile(path.join(root, 'update-target.exe'), 'utf8'), 'original-fixture-executable');
  await page.locator('#update-detail').filter({ hasText: '已取消更新' }).waitFor();
  await page.locator('#install-update').click(); await page.locator('#cancel-update').waitFor();
  assert.deepEqual(errors, []);
  // Actual quit must cancel the second download and clean up without trapping the user.
  await app.close(); app = null;
  assert.deepEqual(await fs.readdir(path.join(root, 'data/cache/updates')), []);
  assert.equal(await fs.readFile(path.join(root, 'update-target.exe'), 'utf8'), 'original-fixture-executable');
  console.log('Concurrent desktop operations passed: full/simple restart permits usage, changed API retains reminder, download permits batch usage/VPN, cancel/retry/quit clean partial files and preserve executable.');
} finally {
  if (app) { await app.evaluate(({ app }) => app.operationQA?.releaseRestart?.()).catch(() => {}); await app.close(); }
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
