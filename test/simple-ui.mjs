import { _electron as electron } from 'playwright';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { managerWindow } from './desktop-unlock.mjs';

const assertSize = (actual, expected) => assert.ok(actual.every((size, i) => Math.abs(size - expected[i]) <= 2), `Unexpected window size: ${actual}`);
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'switchboard-simple-'));
const env = { ...process.env, CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
  CODEX_MANAGER_TEST_DATA: path.join(root, 'data'), PORTABLE_EXECUTABLE_DIR: root, API_SWITCHBOARD_VPN_FIXTURE: '1' };
const executable = process.argv[2] && path.resolve(process.argv[2]), password = env.API_SWITCHBOARD_QA_UNLOCK_PASSWORD;
if (executable) env.PORTABLE_EXECUTABLE_FILE = executable;
delete env.ELECTRON_RUN_AS_NODE; delete env.API_SWITCHBOARD_QA_UNLOCK_PASSWORD;
let app;
async function start() {
  app = await electron.launch({ ...(executable ? { executablePath: executable, args: [] } : { args: ['.'] }), env });
  return managerWindow(app, password);
}
try {
  const page = await start(), errors = [];
  const initialFullSize = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => /\/index\.html$/.test(w.webContents.getURL())).getSize());
  page.on('pageerror', error => errors.push(error.message));
  await page.waitForFunction(() => document.querySelector('#count').textContent === '0');
  await page.waitForFunction(() => !document.querySelector('#detect-codex').disabled && !document.querySelector('#codex-install-status').textContent.includes('检测'));
  await app.evaluate(({ app, dialog }) => {
    const req = process.mainModule.require, base = app.getAppPath();
    const restart = req(base + '/desktop/restart-codex.cjs');
    const { CodexInstaller } = req(base + '/desktop/codex-install.cjs');
    const { VpnClient } = req(base + '/desktop/vpn-client.cjs');
    app.simpleQA = { installed: false, installs: 0, restarts: 0, response: 1, fail: false, vpn: false, vpnActions: [] };
    VpnClient.prototype.call = async function (op) {
      app.simpleQA.vpnActions.push(op);
      if (op === 'shutdown') { this.child = null; return null; }
      this.child = {};
      if (op === 'connect') app.simpleQA.vpn = true;
      if (op === 'disconnect') app.simpleQA.vpn = false;
      return { version: 1, imported: true, connected: app.simpleQA.vpn, phase: app.simpleQA.vpn ? 'connected' : 'disconnected',
        busy: false, mode: 'app', preferredMode: 'app', requestedRegion: 'US', preferredRegion: 'US',
        proxyPort: app.simpleQA.vpn ? 44999 : null, regions: [{ code: 'auto', label: '自动选择' }, { code: 'US', label: '美国' }] };
    };
    VpnClient.prototype.proxyUrl = async () => null;
    CodexInstaller.prototype.check = async function () {
      this.state = { installed: app.simpleQA.installed, phase: app.simpleQA.installed ? 'ready' : 'missing',
        message: app.simpleQA.installed ? '已安装' : '尚未安装 Codex', version: app.simpleQA.installed ? 'fixture-version' : '' };
      return this.status();
    };
    CodexInstaller.prototype.start = async function () {
      app.simpleQA.installs++; this.state = { installed: false, phase: 'awaiting', message: '请在官方安装窗口完成安装' }; return this.status();
    };
    restart.probe = async () => ({ executable: 'C:\\fixture\\Codex.exe', running: true });
    restart.restart = async () => { if (app.simpleQA.fail) throw new Error('模拟重启失败'); app.simpleQA.restarts++; return { restarted: true }; };
    dialog.showMessageBox = async () => ({ response: app.simpleQA.response });
  });
  await page.locator('#close-guide').click();
  await page.waitForFunction(() => !document.querySelector('#detect-codex').disabled);
  await page.locator('#detect-codex').click();
  await page.getByText('尚未安装 Codex', { exact: true }).waitFor();
  await page.locator('#install-codex').click();
  await page.getByText('请在官方安装窗口完成安装', { exact: true }).waitFor();
  assert.equal(await page.locator('#install-codex').isDisabled(), true);
  assert.equal(await app.evaluate(({ app }) => app.simpleQA.installs), 1);
  await page.locator('#interface-toggle').click();
  await page.waitForFunction(() => document.body.dataset.interface === 'simple');
  const windowSize = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => /\/index\.html$/.test(w.webContents.getURL())).getSize());
  assertSize(await windowSize(), [520, 380]);
  assert.equal(await page.locator('.list-section').isVisible(), false);
  assert.equal(await page.locator('#vpn-workspace').isVisible(), false);
  assert.equal(await page.locator('#quick-links-list').isVisible(), false);
  assert.equal(await page.locator('#simple-start').isDisabled(), true);
  await page.locator('#simple-add').click();
  await page.waitForFunction(() => innerWidth >= 700);
  assertSize(await windowSize(), [740, 740]);
  const form = page.locator('#profile-form');
  await form.locator('[name=name]').fill('My API');
  await form.locator('[name=url]').fill('https://api.example.invalid/v1');
  await form.locator('[name=key]').fill('synthetic-key-simple');
  await form.locator('[type=submit]').click();
  await page.waitForFunction(() => document.querySelector('#simple-api option').textContent === 'My API');
  await page.waitForFunction(() => innerWidth < 600);
  assertSize(await windowSize(), [520, 380]);
  assert.equal(await page.locator('#simple-start').isDisabled(), true);
  await app.evaluate(({ app }) => { app.simpleQA.installed = true; });
  await page.locator('#detect-codex').click();
  await page.waitForFunction(() => !document.querySelector('#simple-start').disabled);
  assert.equal(await page.locator('#install-codex').isVisible(), false);
  assert.equal(await page.locator('#codex-setup').isVisible(), false);
  await page.evaluate(() => window.codexManager.request('vpn-status'));
  await page.waitForFunction(() => !document.querySelector('#simple-network-toggle').disabled);
  await page.locator('#simple-network-toggle').check();
  await page.locator('#simple-network-status').filter({ hasText: '已连接' }).waitFor();
  await page.waitForFunction(() => !document.querySelector('#simple-network-toggle').disabled);
  await page.locator('#simple-network-toggle').uncheck();
  await page.locator('#simple-network-status').filter({ hasText: '未连接' }).waitFor();
  assert.ok((await app.evaluate(({ app }) => app.simpleQA.vpnActions)).includes('connect'));
  assert.ok((await app.evaluate(({ app }) => app.simpleQA.vpnActions)).includes('disconnect'));
  await page.locator('#simple-start').click();
  await page.getByText('已切换，Codex 已重新打开', { exact: true }).waitFor();
  assert.equal(await app.evaluate(({ app }) => app.simpleQA.restarts), 1);
  assert.equal(JSON.parse(await fs.readFile(path.join(root, 'codex/auth.json'), 'utf8')).OPENAI_API_KEY, 'synthetic-key-simple');
  const originalId = await page.locator('#simple-api').inputValue();
  const secondId = await page.evaluate(async () => {
    await api('save', { name: 'Second API', url: 'https://second.example.invalid/v1', key: 'synthetic-second-key', model: 'fixture', effort: 'high', adapter: 'none' });
    const second = (await api('state')).profiles.find(p => p.name === 'Second API');
    await api('switch', { id: second.id }); await load(); return second.id;
  });
  assert.equal(await page.locator('#simple-api').inputValue(), secondId, 'Simple selection must follow an API changed through another entry point');
  await page.locator('#simple-api').selectOption(originalId);
  await page.evaluate(() => load());
  assert.equal(await page.locator('#simple-api').inputValue(), originalId, 'An unstarted manual selection should survive a refresh');
  await page.evaluate(async ({ originalId, secondId }) => { await api('switch', { id: originalId }); await api('delete', { id: secondId }); await load(); }, { originalId, secondId });
  await app.evaluate(({ app }) => { app.simpleQA.response = 0; });
  await page.locator('#simple-start').click();
  await page.getByText('API 已切换，稍后重启 Codex 即可', { exact: true }).waitFor();
  assert.equal(await page.locator('#restart-reminder').isVisible(), true);
  await app.evaluate(({ app }) => { app.simpleQA.response = 1; app.simpleQA.fail = true; });
  await page.locator('#simple-start').click();
  await page.locator('#simple-feedback').filter({ hasText: '模拟重启失败' }).waitFor();
  assert.equal(await page.locator('#simple-start').isEnabled(), true);
  await page.locator('#restart-now').click();
  await page.waitForFunction(() => document.querySelector('#restart-reminder p').textContent === '模拟重启失败' && !document.body.classList.contains('busy'));
  assert.equal(await page.locator('#restart-reminder p').isVisible(), true, 'Simple mode must show actionable restart errors');
  await app.evaluate(({ app }) => { app.simpleQA.fail = false; });
  await page.locator('#simple-start').click();
  await page.getByText('已切换，Codex 已重新打开', { exact: true }).waitFor();
  await page.waitForFunction(() => !document.querySelector('#simple-start').disabled);
  await fs.mkdir('test-output', { recursive: true });
  for (const theme of ['light', 'dark', 'rainbow']) {
    await page.evaluate(theme => window.managerTheme.apply(theme), theme);
    await page.waitForTimeout(150);
    assert.ok(await page.locator('#open-links').evaluate(node => node.getBoundingClientRect().bottom <= innerHeight));
    assert.ok(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight + 1));
    await page.screenshot({ path: `test-output/simple-compact-${theme}.png` });
  }
  await page.locator('#open-links').click();
  await page.waitForFunction(() => innerWidth >= 700);
  await page.locator('#close-links').click();
  await page.waitForFunction(() => innerWidth < 600);
  assertSize(await windowSize(), [520, 380]);
  for (const [width, theme] of [[1440, 'light'], [768, 'light'], [390, 'light'], [1080, 'dark'], [1080, 'rainbow']]) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(theme => window.managerTheme.apply(theme), theme);
    await page.waitForTimeout(250);
    assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth + 1));
    assert.ok(await page.locator('#simple-workspace').evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    await page.screenshot({ path: `test-output/simple-${width}-${theme}.png`, fullPage: true });
  }
  await page.locator('#simple-client').selectOption('claude');
  assert.equal(await page.locator('#codex-setup').isVisible(), false);
  assert.ok((await page.locator('#simple-start').getAttribute('title')).includes('Claude Code'));
  await page.locator('#simple-client').selectOption('codex');
  const before = await fs.readFile(path.join(root, 'data/profiles.json'), 'utf8');
  await page.locator('#interface-toggle').click();
  await page.waitForFunction(() => document.body.dataset.interface === 'full');
  const restoredFull = await windowSize();
  // Windows rounds restored outer bounds at fractional desktop DPI.
  assert.ok(restoredFull.every((size, index) => Math.abs(size - initialFullSize[index]) <= 2));
  assert.equal(await page.locator('.list-section').isVisible(), true);
  assert.equal(await page.locator('.profile').count(), 1);
  assert.equal(await fs.readFile(path.join(root, 'data/profiles.json'), 'utf8'), before);
  await page.locator('#interface-toggle').click();
  await page.waitForFunction(() => document.body.dataset.interface === 'simple');
  assert.deepEqual(errors, []);
  await app.close(); app = null;
  const reopened = await start();
  await reopened.waitForFunction(() => document.body.dataset.interface === 'simple');
  assertSize(await windowSize(), [520, 380]);
  assert.equal(await reopened.locator('#simple-api option').textContent(), 'My API');
  async function setStartup(page, value) {
    if (await page.evaluate(() => document.body.dataset.interface === 'simple')) {
      await page.locator('#interface-toggle').click();
      await page.waitForFunction(() => document.body.dataset.interface === 'full');
    }
    await page.locator('#settings').click();
    await page.locator('#startup-interface').selectOption(value);
    await page.locator('#save-settings').click();
    await page.locator('#settings-notice').filter({ hasText: '已保存' }).waitFor();
    await page.locator('#close-settings').click();
  }
  await setStartup(reopened, 'simple');
  // Last used mode is full; explicit simple must still win on restart.
  await app.close(); app = null;
  const fixedSimple = await start();
  await fixedSimple.waitForFunction(() => document.body.dataset.interface === 'simple');
  assertSize(await windowSize(), [520, 380]);
  await setStartup(fixedSimple, 'full');
  await fixedSimple.locator('#interface-toggle').click();
  await fixedSimple.waitForFunction(() => document.body.dataset.interface === 'simple');
  await app.close(); app = null;
  const fixedFull = await start();
  await fixedFull.waitForFunction(() => document.body.dataset.interface === 'full');
  const fullSize = await windowSize(); assert.ok(fullSize[0] >= 1038 && fullSize[1] >= 818);
  assert.equal(await fixedFull.locator('.profile').count(), 1);
  console.log('Simple interface passed: compact native size, dialog resize/restore, save/switch, mocked install/restart/VPN, cancel/retry, unchanged profiles, remember/fixed startup modes, themes and responsive layouts.');
} finally {
  await app?.close();
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
