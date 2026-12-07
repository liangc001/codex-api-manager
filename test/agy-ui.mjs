import { _electron as electron } from 'playwright';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { managerWindow } from './desktop-unlock.mjs';

const executable = process.argv[2] && path.resolve(process.argv[2]);
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'switchboard-agy-ui-'));
const env = { ...process.env, CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
  GEMINI_CLI_HOME: path.join(root, 'unused-gemini'), CODEX_MANAGER_TEST_DATA: path.join(root, 'data'), PORTABLE_EXECUTABLE_DIR: root,
  API_SWITCHBOARD_VPN_FIXTURE: '1', GEMINI_API_KEY: 'must-not-enter-agy', AGY_ADC_AUTH: 'must-not-enter-agy' };
const password = env.API_SWITCHBOARD_QA_UNLOCK_PASSWORD;
const themePassword = env.MANAGER_THEME_TEST_PASSWORD;
delete env.ELECTRON_RUN_AS_NODE; delete env.API_SWITCHBOARD_QA_UNLOCK_PASSWORD;
delete env.MANAGER_THEME_TEST_PASSWORD;
if (executable) env.PORTABLE_EXECUTABLE_FILE = path.join(root, 'fixture.exe');
let app;
async function until(check, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 75)); }
  throw new Error('agy UI did not settle');
}
try {
  app = await electron.launch({ ...(executable ? { executablePath: executable, args: [] } : { args: ['.'] }), env });
  const page = await managerWindow(app, password), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.locator('#close-guide').click();
  await app.evaluate(({ app }) => {
    const req = process.mainModule.require, base = app.getAppPath();
    const { AgyCli } = req(base + '/desktop/agy-cli.cjs'), { AgyCredentials } = req(base + '/desktop/agy-credentials.cjs');
    const { sameCredential } = req(base + '/agy.mjs'), { VpnClient } = req(base + '/desktop/vpn-client.cjs');
    const entry = (email, token) => ({ blob: Buffer.from(JSON.stringify({ auth_method: 'consumer', id_token_email: email,
      token: { access_token: 'access-' + token, refresh_token: token, expiry: '2030-01-01T00:00:00Z' } })).toString('base64'),
      userName: 'antigravity', comment: '', alias: '', persist: 2, flags: 0 });
    app.agyQA = { entry: entry('personal@example.invalid', 'synthetic-personal'), installed: true, running: false,
      blockProxy: false, waitLogin: false, starts: [], proxyCalls: 0, killed: 0, responses: 1, quotaMode: 'success', quotaCalls: 0 };
    AgyCredentials.prototype.read = async () => {
      if (app.agyQA.delayReadOnce) { app.agyQA.delayReadOnce = false; app.agyQA.delayEntered = true; await new Promise(resolve => setTimeout(resolve, 600)); }
      return structuredClone(app.agyQA.entry);
    };
    AgyCredentials.prototype.owner = async () => 'isolated-agy-qa';
    AgyCredentials.prototype.replace = async (before, after) => {
      if (!sameCredential(before, app.agyQA.entry)) throw new Error('Simulated foreign credential change');
      app.agyQA.entry = structuredClone(after);
    };
    AgyCli.prototype.installed = async () => app.agyQA.installed;
    AgyCli.prototype.requireInstallation = async () => 'C:\\fixture\\agy.exe';
    AgyCli.prototype.supportsLogin = async () => true;
    AgyCli.prototype.running = async () => app.agyQA.running;
    AgyCli.prototype.usage = async ({ signal, onReady }) => {
      app.agyQA.quotaCalls++; onReady?.();
      if (app.agyQA.quotaMode === 'block') return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('已取消')), { once: true }));
      if (app.agyQA.quotaMode === 'error') throw new Error('额度查询超时，请检查 agy 专用代理后重试。');
      return { response: 'must-not-show-raw-response', command: { name: 'usage', data: { groups: [
        { name: 'Gemini Models', buckets: [
          { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: .72, reset_time: null },
          { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1, reset_time: '2030-01-01T00:00:00Z' },
        ] },
        { name: 'Claude and GPT models', buckets: [
          { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1, reset_time: null },
          { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0, reset_time: '2030-01-01T01:00:00Z' },
        ] },
      ] } } };
    };
    VpnClient.prototype.agyProxy = async ({ signal } = {}) => {
      app.agyQA.proxyCalls++;
      if (app.agyQA.blockProxy) return new Promise((_, reject) => {
        if (signal?.aborted) reject(new Error('已取消启动 agy。'));
        else signal?.addEventListener('abort', () => reject(new Error('已取消启动 agy。')), { once: true });
      });
      return 'http://127.0.0.1:10838';
    };
    AgyCli.prototype.start = async function(file, args, options) {
      app.agyQA.starts.push({ file, args, proxy: options.env.HTTPS_PROXY, hasApiKey: !!options.env.GEMINI_API_KEY, hasAdc: !!options.env.AGY_ADC_AUTH });
      const child = new (req('node:events').EventEmitter)(); child.pid = 2147480000; child.unref = () => {};
      child.kill = () => { app.agyQA.killed++; process.nextTick(() => child.emit('exit', 1)); return true; };
      if (args.includes('--login')) {
        app.agyQA.entry = entry(app.agyQA.waitLogin ? 'canceled@example.invalid' : 'team@example.invalid', app.agyQA.waitLogin ? 'synthetic-canceled' : 'synthetic-team');
        if (!app.agyQA.waitLogin) setTimeout(() => child.emit('exit', 0), 100);
      }
      return child;
    };
  });
  await page.locator('#client-agy').click(); await page.locator('#agy-workspace').waitFor();
  await until(async () => await page.locator('#agy-current-email').textContent() === 'personal@example.invalid');
  assert.equal(await page.locator('#client-gemini').count(), 0);
  assert.equal(await page.locator('.monitor-section').isVisible(), false);
  assert.equal(await page.locator('#agy-install').isVisible(), false);
  assert.equal(await page.locator('#agy-open').isEnabled(), true);
  await page.locator('#agy-open').click();
  await until(async () => (await app.evaluate(({ app }) => app.agyQA.starts)).length === 1);
  let starts = await app.evaluate(({ app }) => app.agyQA.starts);
  assert.equal(starts[0].proxy, 'http://127.0.0.1:10838');
  assert.equal(starts[0].hasApiKey, false); assert.equal(starts[0].hasAdc, false);
  assert.deepEqual(starts[0].args, ['--settings', '{"modelProvider":""}']);
  await page.locator('#agy-save-current').click();
  await until(async () => await page.locator('.agy-account').count() === 1);
  await page.locator('#agy-refresh-quota').click();
  await page.locator('.agy-quota-label strong').filter({ hasText: /^72%$/ }).waitFor();
  const summary = page.locator('.agy-account.is-active .agy-account-quota');
  await summary.getByText('Gemini · 5 小时 100% / 每周 72%', { exact: true }).waitFor();
  await summary.getByText('Claude / GPT · 5 小时 0% / 每周 100%', { exact: true }).waitFor();
  assert.equal(await page.getByRole('meter', { name: 'Weekly Limit Remaining剩余额度' }).first().getAttribute('aria-valuenow'), '72');
  assert.ok(!(await page.locator('#agy-workspace').textContent()).includes('must-not-show-raw-response'));
  const stableMenu = page.locator('.agy-more > summary').first();
  await stableMenu.click(); await stableMenu.focus();
  await page.waitForTimeout(2800);
  assert.equal(await page.locator('.agy-more').first().getAttribute('open'), '');
  await stableMenu.press('Escape');
  await app.evaluate(({ app }) => { app.agyQA.quotaMode = 'block'; });
  await page.locator('#agy-refresh-quota').click(); await page.locator('#agy-cancel-quota').waitFor();
  assert.equal(await page.locator('#agy-open').isEnabled(), false);
  await page.locator('#agy-cancel-quota').click();
  await until(async () => await page.locator('#agy-refresh-quota').isEnabled());
  assert.equal(await page.locator('.agy-quota-label strong').first().textContent(), '72%');
  await app.evaluate(({ app }) => { app.agyQA.quotaMode = 'error'; });
  await page.locator('#agy-refresh-quota').click(); await page.locator('#agy-quota-error').filter({ hasText: '超时' }).waitFor();
  await app.evaluate(({ app }) => { app.agyQA.quotaMode = 'success'; });
  await page.locator('#agy-refresh-quota').click(); await until(async () => !(await page.locator('#agy-quota-error').isVisible()));
  await page.locator('#add').click();
  await until(async () => await page.locator('.agy-account').count() === 2);
  assert.equal(await page.locator('#agy-current-email').textContent(), 'personal@example.invalid', 'Adding must restore the original login.');
  const team = page.locator('.agy-account').filter({ hasText: 'team@example.invalid' });
  await app.evaluate(({ app }) => { app.agyQA.running = true; });
  await team.locator('.agy-switch').click(); await page.locator('#agy-message').filter({ hasText: '请先退出' }).waitFor();
  await app.evaluate(({ app }) => { app.agyQA.running = false; });
  await team.locator('.agy-switch').click();
  await until(async () => await page.locator('#agy-current-email').textContent() === 'team@example.invalid');
  await team.locator('.agy-more > summary').click();
  await team.getByRole('button', { name: '重命名 team@example.invalid' }).click();
  await page.locator('#agy-name-input').fill('工作账号');
  await page.locator('#agy-name-form').getByRole('button', { name: '保存', exact: true }).click();
  await page.getByText('工作账号', { exact: true }).waitFor();
  await page.locator('#agy-search').fill('工作'); assert.equal(await page.locator('.agy-account').count(), 1);
  await page.locator('#agy-search').fill('not-present'); await page.locator('#agy-no-match').waitFor();
  await page.locator('#agy-search').fill(''); assert.equal(await page.locator('.agy-account').count(), 2);
  await app.evaluate(({ app }) => { app.agyQA.waitLogin = true; });
  await page.locator('#add').click(); await page.locator('#agy-cancel-login').waitFor();
  await until(async () => (await app.evaluate(({ app }) => app.agyQA.starts)).length === 3);
  await page.locator('#agy-cancel-login').click();
  await until(async () => (await app.evaluate(({ app }) => app.agyQA.killed)) === 1);
  await until(async () => !(await page.evaluate(() => window.codexManager.request('agy-state'))).recovery);
  assert.equal((await page.evaluate(() => window.codexManager.request('agy-state'))).accounts.length, 2);
  assert.equal(await page.locator('#agy-current-email').textContent(), 'team@example.invalid');
  await app.evaluate(({ app }) => { app.agyQA.blockProxy = true; });
  await page.locator('#agy-open').click();
  await page.locator('#agy-login-message').filter({ hasText: '专用代理' }).waitFor();
  await page.locator('#agy-cancel-login').click();
  await until(async () => await page.locator('#agy-open').isEnabled());
  assert.equal((await app.evaluate(({ app }) => app.agyQA.starts)).length, 3, 'Canceled proxy preparation must not launch a terminal.');
  await app.evaluate(({ app }) => { app.agyQA.blockProxy = false; });
  await page.locator('#interface-toggle').click();
  await until(async () => await page.locator('body').getAttribute('data-interface') === 'simple');
  assert.equal(await page.locator('#simple-client').inputValue(), 'agy');
  const accountState = await page.evaluate(() => window.codexManager.request('state', { client: 'agy' }));
  const personal = accountState.accounts.find(row => row.email === 'personal@example.invalid');
  await page.locator('#simple-api').selectOption(personal.id); await page.locator('#simple-start').click();
  await until(async () => (await app.evaluate(({ app }) => app.agyQA.starts)).length === 4);
  const state = await page.evaluate(() => window.codexManager.request('state', { client: 'agy' }));
  assert.equal(state.currentEmail, 'personal@example.invalid');
  assert.equal(await page.locator('#simple-agy-quota').isVisible(), true);
  assert.ok((await page.locator('#simple-agy-quota-text').textContent()).includes('72%'));
  assert.ok((await page.locator('#simple-agy-quota-text').textContent()).includes('Claude / GPT · 5 小时 0% / 每周 100%'));
  for (const marker of ['synthetic-personal', 'synthetic-team', 'blob', 'refresh_token']) assert.ok(!JSON.stringify(state).includes(marker));
  await page.locator('#simple-client').selectOption('codex');
  await until(async () => await page.locator('body').getAttribute('data-client') === 'codex');
  assert.equal((await page.evaluate(() => window.codexManager.request('state', { client: 'codex' }))).profiles.length, 0);
  await page.locator('#interface-toggle').click(); await page.locator('#client-claude').click();
  await until(async () => await page.locator('body').getAttribute('data-client') === 'claude');
  assert.equal((await page.evaluate(() => window.codexManager.request('state', { client: 'claude' }))).profiles.length, 0);
  await page.locator('#client-agy').click();
  await app.evaluate(({ app }) => { app.agyQA.delayReadOnce = true; app.agyQA.delayEntered = false; });
  await page.evaluate(() => { void load(); });
  await until(async () => await app.evaluate(({ app }) => app.agyQA.delayEntered));
  await page.locator('#client-codex').click(); await page.waitForTimeout(750);
  assert.equal(await page.evaluate(() => Object.hasOwn(state, 'accounts')), false, 'An old agy response must not replace Codex state.');
  await page.locator('#client-agy').click();
  assert.equal(await page.locator('#simple-api option').count(), 2, 'Returning from another client must restore agy options.');
  if (!executable) {
    await fs.mkdir('test-output/agy-qa', { recursive: true });
    for (const [theme, width] of [['light', 1440], ['dark', 768], ['rainbow', 390]]) {
      if (theme === 'rainbow' && !themePassword) continue;
      await page.setViewportSize({ width, height: 950 });
      await page.evaluate(async ({ theme, themePassword }) => {
        const value = await window.codexManager.request('state', { client: 'agy' });
        const result = await window.codexManager.request('settings', { ...value.settings, theme,
          ...(theme === 'rainbow' ? { unlockPassword: themePassword } : {}) });
        if (result.error) throw new Error(result.error);
        await load();
      }, { theme, themePassword });
      await page.waitForTimeout(200); await page.screenshot({ path: 'test-output/agy-qa/' + theme + '-' + width + '.png', fullPage: true });
      assert.equal(await page.locator('html').getAttribute('data-palette'), theme);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    }
  }
  assert.deepEqual(errors, []);
  const encrypted = await fs.readFile(path.join(root, 'data/agy-accounts.enc'), 'utf8');
  assert.ok(!encrypted.includes('example.invalid')); assert.ok(!encrypted.includes('synthetic-'));
  starts = await app.evaluate(({ app }) => app.agyQA.starts);
  assert.ok(starts.every(row => row.file.endsWith('agy.exe') && row.proxy.endsWith(':10838') && !row.hasAdc && !row.hasApiKey));
  console.log('agy UI passed: detected native client, current login, official login-only flow with exact restoration, native credential switch, running-client protection, dedicated proxy, login/proxy cancellation, simple startup, encrypted state and themes. No personal credentials, real VPN or Google login was changed.');
} finally { await app?.close(); await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); }
