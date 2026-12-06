import { _electron as electron } from 'playwright';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { managerWindow } from './desktop-unlock.mjs';

const packaged = process.argv[2] && path.resolve(process.argv[2]);
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'switchboard-gemini-ui-'));
const homeRoot = path.join(root, 'google'), home = path.join(homeRoot, '.gemini');
const env = { ...process.env, CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
  GEMINI_CLI_HOME: homeRoot, CODEX_MANAGER_TEST_DATA: path.join(root, 'data'), PORTABLE_EXECUTABLE_DIR: root,
  API_SWITCHBOARD_VPN_FIXTURE: '1', GEMINI_API_KEY: 'must-not-enter-google-terminal', GOOGLE_GENAI_USE_VERTEXAI: 'true' };
const password = env.API_SWITCHBOARD_QA_UNLOCK_PASSWORD;
delete env.ELECTRON_RUN_AS_NODE; delete env.API_SWITCHBOARD_QA_UNLOCK_PASSWORD;
if (packaged) env.PORTABLE_EXECUTABLE_FILE = path.join(root, 'fixture.exe');
let app;
async function until(check, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 75)); }
  throw new Error('Gemini UI did not settle');
}
try {
  await fs.mkdir(home, { recursive: true });
  await fs.writeFile(path.join(home, 'oauth_creds.json'), JSON.stringify({ refresh_token: 'synthetic-refresh-first', access_token: 'synthetic-access-first' }));
  await fs.writeFile(path.join(home, 'google_accounts.json'), '{"active":"personal@example.invalid","old":[]}');
  await fs.writeFile(path.join(home, 'settings.json'), '{"theme":"keep","security":{"auth":{"selectedType":"oauth-personal"}}}');
  app = await electron.launch({ ...(packaged ? { executablePath: packaged, args: [] } : { args: ['.'] }), env });
  const page = await managerWindow(app, password), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.locator('#close-guide').click();
  await app.evaluate(({ app }) => {
    const req = process.mainModule.require, base = app.getAppPath(), fs = req('node:fs/promises'), path = req('node:path');
    const { GeminiCli } = req(base + '/desktop/gemini-cli.cjs');
    req(base + '/gemini.mjs').GeminiAccounts.prototype.verifyIdentity = async () => {};
    app.geminiQA = { installed: true, running: false, starts: [], login: 0 };
    GeminiCli.prototype.installed = async () => app.geminiQA.installed;
    GeminiCli.prototype.running = async () => app.geminiQA.running;
    GeminiCli.prototype.start = async function(options) {
      const isolated = options.env.GEMINI_CLI_HOME !== process.env.GEMINI_CLI_HOME;
      app.geminiQA.starts.push({ isolated, hasApiKey: !!options.env.GEMINI_API_KEY, auth: options.env.GOOGLE_GENAI_USE_GCA });
      if (isolated) {
        app.geminiQA.login++;
        const folder = path.join(options.env.GEMINI_CLI_HOME, '.gemini');
        await fs.writeFile(path.join(folder, 'oauth_creds.json'), JSON.stringify({ refresh_token: 'synthetic-refresh-team', access_token: 'synthetic-access-team' }));
        await fs.writeFile(path.join(folder, 'google_accounts.json'), '{"active":"team@example.invalid","old":[]}');
      }
      const child = new (req('node:events').EventEmitter)(); child.pid = 2147480000; child.unref = () => {};
      return child;
    };
  });
  await page.locator('#client-gemini').click();
  await page.locator('#gemini-workspace').waitFor();
  await until(async () => await page.locator('#gemini-current-email').textContent() === 'personal@example.invalid');
  assert.equal(await page.locator('.list-section').isVisible(), false);
  assert.equal(await page.locator('.monitor-section').isVisible(), false);
  assert.equal(await page.locator('#client-codex').getAttribute('aria-pressed'), 'false');
  assert.equal(await page.locator('#client-gemini').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('#add').textContent(), '添加账号');
  await page.locator('#gemini-save-current').click();
  await page.locator('.gemini-account').filter({ hasText: 'personal@example.invalid' }).waitFor();
  await page.locator('#add').click();
  await until(async () => await page.locator('.gemini-account').count() === 2);
  assert.equal((await app.evaluate(({ app }) => app.geminiQA)).login, 1);
  assert.equal(JSON.parse(await fs.readFile(path.join(home, 'oauth_creds.json'))).refresh_token, 'synthetic-refresh-first');
  const team = page.locator('.gemini-account').filter({ hasText: 'team@example.invalid' });
  await app.evaluate(({ app }) => { app.geminiQA.running = true; });
  await team.locator('.gemini-switch').click();
  await page.locator('#gemini-message').filter({ hasText: '请先退出' }).waitFor();
  assert.equal(JSON.parse(await fs.readFile(path.join(home, 'oauth_creds.json'))).refresh_token, 'synthetic-refresh-first');
  await app.evaluate(({ app }) => { app.geminiQA.running = false; });
  await team.locator('.gemini-switch').click();
  await until(async () => JSON.parse(await fs.readFile(path.join(home, 'oauth_creds.json'))).refresh_token === 'synthetic-refresh-team');
  await until(async () => await page.locator('#gemini-current-email').textContent() === 'team@example.invalid');
  await team.getByRole('button', { name: '重命名 team@example.invalid' }).click();
  await page.locator('#gemini-name-input').fill('工作账号');
  await page.locator('#gemini-name-form').getByRole('button', { name: '保存', exact: true }).click();
  await page.getByText('工作账号', { exact: true }).waitFor();
  await page.locator('#gemini-open').click();
  await until(async () => (await app.evaluate(({ app }) => app.geminiQA.starts)).length === 2);
  const starts = await app.evaluate(({ app }) => app.geminiQA.starts);
  assert.deepEqual(starts.map(item => item.hasApiKey), [false, false]);
  assert.deepEqual(starts.map(item => item.isolated), [true, false]);
  const state = await page.evaluate(() => window.codexManager.request('state', { client: 'gemini' }));
  assert.ok(!JSON.stringify(state).includes('synthetic-refresh')); assert.ok(!JSON.stringify(state).includes('synthetic-access'));
  const invalidRoute = await page.evaluate(() => window.codexManager.request('save', { client: 'gemini', name: 'Wrong', key: 'wrong' }));
  assert.ok(invalidRoute.error);
  const beforeExport = await fs.readFile(path.join(home, 'oauth_creds.json'));
  await app.evaluate(({ app, dialog }, destination) => {
    app.geminiQA.previousSaveDialog = dialog.showSaveDialog;
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: destination });
  }, path.join(home, 'oauth_creds.json'));
  const protectedExport = await page.evaluate(async () => {
    await window.codexManager.request('save', { client: 'codex', name: 'Cross-client export fixture', url: 'https://fixture.invalid/v1',
      key: 'synthetic-export-key', model: 'fixture', effort: 'high', adapter: 'none' });
    const codex = await window.codexManager.request('state', { client: 'codex' });
    return window.codexManager.request('export-profiles', { client: 'codex', ids: [codex.profiles[0].id] });
  });
  assert.ok(protectedExport.error);
  assert.deepEqual(await fs.readFile(path.join(home, 'oauth_creds.json')), beforeExport);
  await app.evaluate(({ app, dialog }) => { dialog.showSaveDialog = app.geminiQA.previousSaveDialog; });
  await page.locator('#settings').click();
  assert.equal(await page.locator('#settings-tab-support').isVisible(), false);
  await page.locator('[data-settings-tab="data"]').click();
  await page.locator('#storage-details > summary').click();
  await page.locator('#client-config-label').filter({ hasText: 'Gemini CLI 配置目录' }).waitFor();
  await page.locator('#close-settings').click();
  await page.locator('#interface-toggle').click();
  await until(async () => await page.locator('body').getAttribute('data-interface') === 'simple');
  assert.equal(await page.locator('#simple-client').inputValue(), 'gemini');
  const personal = state.accounts.find(item => item.email === 'personal@example.invalid');
  await page.locator('#simple-api').selectOption(personal.id);
  await page.locator('#simple-start').click();
  await until(async () => JSON.parse(await fs.readFile(path.join(home, 'oauth_creds.json'))).refresh_token === 'synthetic-refresh-first');
  await until(async () => (await app.evaluate(({ app }) => app.geminiQA.starts)).length === 3);
  await page.locator('#simple-client').selectOption('codex');
  await until(async () => await page.locator('body').getAttribute('data-client') === 'codex');
  assert.equal(await page.locator('#simple-add').textContent(), '添加 API');
  await page.locator('#interface-toggle').click();
  await page.locator('#client-claude').click();
  await until(async () => await page.locator('body').getAttribute('data-client') === 'claude');
  assert.equal((await page.evaluate(() => window.codexManager.request('state', { client: 'claude' }))).profiles.length, 0);
  await page.locator('#client-gemini').click();
  const current = await page.evaluate(() => window.codexManager.request('state', { client: 'gemini' }));
  assert.equal(current.accounts.length, 2);
  if (!packaged) {
    await fs.mkdir('test-output/gemini-qa', { recursive: true });
    for (const [theme, width] of [['light', 1440], ['dark', 768], ['rainbow', 390]]) {
      await page.setViewportSize({ width, height: 1000 });
      await page.evaluate(theme => window.managerTheme.apply(theme, true), theme);
      await page.waitForTimeout(200);
      await page.screenshot({ path: 'test-output/gemini-qa/' + theme + '-' + width + '.png', fullPage: true });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, 'Horizontal overflow at ' + width);
    }
  }
  assert.deepEqual(errors, []);
  const encrypted = await fs.readFile(path.join(root, 'data/gemini-accounts.enc'), 'utf8');
  assert.ok(!encrypted.includes('example.invalid')); assert.ok(!encrypted.includes('synthetic-refresh'));
  await assert.rejects(fs.stat(path.join(root, 'codex/auth.json')), { code: 'ENOENT' });
  console.log('Gemini Google account UI passed: current login, isolated official-login boundary, actual credential switch, active-CLI protection, rename, terminal auth environment, simple/full modes, cross-client isolation, encryption and responsive themes. No real Google login or model call was made.');
} finally {
  await app?.close();
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
