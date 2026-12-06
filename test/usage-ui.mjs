import { _electron as electron } from 'playwright';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { managerWindow } from './desktop-unlock.mjs';

const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'manager-usage-ui-'));
const env = { ...process.env, CODEX_HOME: path.join(temp, 'codex'), CODEX_MANAGER_TEST_DATA: path.join(temp, 'data'), PORTABLE_EXECUTABLE_DIR: temp };
const password = env.API_SWITCHBOARD_QA_UNLOCK_PASSWORD;
delete env.API_SWITCHBOARD_QA_UNLOCK_PASSWORD;
delete env.ELECTRON_RUN_AS_NODE;
let app;
const errors = [];
async function launch() {
  const executable = process.argv[2];
  app = await electron.launch({ ...(executable ? { executablePath: path.resolve(executable), args: [] } : { args: ['.'] }), env });
  const page = await managerWindow(app, password);
  page.on('pageerror', e => errors.push(e.message));
  await page.waitForFunction(() => document.querySelector('#count').textContent !== '');
  await app.evaluate(({ app }) => {
    const { Manager } = process.mainModule.require(app.getAppPath() + '/core.mjs');
    app.usageCalls = [];
    Manager.prototype.refresh = async function (id) {
      app.usageCalls.push(id); await new Promise(resolve => setTimeout(resolve, 80));
      if (app.usageFail) throw new Error('合成的用量查询失败');
      return { status: 'ok' };
    };
  });
  return page;
}
try {
  let page = await launch();
  await page.locator('#close-guide').click();
  for (const [name, adapter, key] of [['Alpha', 'auto', 'fake-alpha-key'], ['Beta', 'auto', 'fake-beta-key'], ['Disabled', 'none', 'fake-disabled-key'], ['No key', 'auto', '']]) {
    await page.evaluate(p => window.codexManager.request('save', p), { name, adapter, key, url: 'https://usage-qa.example/v1', model: 'qa-model', effort: 'high' });
  }
  await page.evaluate(() => load());
  await page.getByRole('button', { name: '查看详情 Alpha', exact: true }).click();
  await page.locator('#details-refresh').click();
  await page.waitForFunction(() => !document.body.classList.contains('busy'));
  assert.equal(await page.locator('#details-refresh').isEnabled(), true, 'Details refresh must become usable after completion');
  await app.evaluate(({ app }) => { app.usageFail = true; });
  await page.locator('#details-refresh').click();
  await page.waitForFunction(() => !document.body.classList.contains('busy'));
  assert.equal(await page.locator('#details-refresh').isEnabled(), true, 'Details refresh must allow a retry after failure');
  await app.evaluate(({ app }) => { app.usageFail = false; });
  await page.locator('#details-refresh').click();
  await page.waitForFunction(() => !document.body.classList.contains('busy'));
  assert.equal(await app.evaluate(({ app }) => app.usageCalls.length), 3);
  await page.locator('#close-api-details').click();
  await app.evaluate(({ app }) => { app.usageCalls = []; });
  await page.locator('#refresh-all').click();
  assert.equal(await page.locator('#usage-list input:disabled').count(), 2);
  await page.locator('#usage-clear').click();
  assert.equal(await page.locator('#submit-usage').isDisabled(), true);
  await page.locator('#usage-all').check();
  assert.equal(await page.locator('#usage-list input:checked').count(), 2);
  await page.locator('#usage-list input').nth(1).uncheck();
  assert.equal(await page.locator('#usage-all').evaluate(n => n.indeterminate), true);
  const selected = await page.locator('#usage-list input').first().getAttribute('data-id');
  await fs.mkdir('test-output', { recursive: true });
  for (const width of [1440, 768, 390]) {
    await page.setViewportSize({ width, height: 850 });
    await page.screenshot({ path: `test-output/usage-${width}.png`, fullPage: true });
    assert.ok(await page.locator('#usage-dialog').evaluate(n => n.scrollWidth <= n.clientWidth));
  }
  await page.locator('#submit-usage').click();
  await page.waitForFunction(() => !document.body.classList.contains('busy'));
  assert.deepEqual(await app.evaluate(({ app }) => app.usageCalls), [selected]);
  const settings = JSON.parse(await fs.readFile(path.join(temp, 'data', 'settings.json'), 'utf8'));
  assert.deepEqual(settings.usageSelection, [selected]);
  assert.ok(!JSON.stringify(settings).includes('fake-alpha-key'));
  await app.evaluate(({ app, BrowserWindow }) => {
    const req = process.mainModule.require;
    const { UsageSchedule } = req(app.getAppPath() + '/usage-schedule.mjs');
    const { Manager } = req(app.getAppPath() + '/core.mjs');
    const original = UsageSchedule.prototype.schedule;
    UsageSchedule.prototype.schedule = function () {
      this.setTimer = (callback, delay) => {
        app.runScheduledUsage = callback;
        app.scheduledUsageDelay = delay;
        return setTimeout(() => {}, delay).unref();
      };
      return original.call(this);
    };
    app.automaticCalls = [];
    Manager.prototype.refreshInBackground = async function (profile) {
      app.automaticCalls.push({ id: profile.id, visible: BrowserWindow.getAllWindows()[0].isVisible() });
      await this.exclusive(() => this.saveUsage(profile, { status: 'ok', remaining: 123, unit: 'USD', checkedAt: new Date().toISOString() }));
      return true;
    };
  });
  const interval = () => page.getByRole('combobox', { name: '额度自动刷新间隔' });
  assert.equal(await interval().inputValue(), '0');
  for (const width of [1440, 768, 390]) {
    await page.setViewportSize({ width, height: 850 });
    assert.equal(await interval().isVisible(), true);
    assert.ok(await page.locator('.api-filters').evaluate(node => node.scrollWidth <= node.clientWidth));
  }
  await interval().selectOption('15');
  await page.waitForFunction(() => state.settings.usageRefreshMinutes === 15);
  await page.locator('#client-agy').click();
  await page.locator('#agy-workspace').waitFor();
  assert.equal(await interval().inputValue(), '15');
  await page.locator('#interface-toggle').click();
  await page.locator('.simple-usage-refresh select').waitFor();
  assert.equal(await interval().inputValue(), '15');
  await page.locator('#interface-toggle').click();
  await page.locator('#client-codex').click();
  // Saving unrelated settings must retain the selection.
  await page.locator('#settings').click();
  assert.equal(await page.locator('#settings-dialog [aria-label="额度自动刷新间隔"]').count(), 0);
  await page.locator('#settings-tab-data').click();
  await page.locator('#logging-enabled').uncheck();
  await page.locator('#save-settings').click();
  await page.waitForFunction(() => document.querySelector('#settings-notice').textContent === '已保存');
  await page.locator('#close-settings').click();
  await app.evaluate(async ({ app, BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    window.hide();
    try { await app.runScheduledUsage(); }
    finally { window.show(); }
  });
  assert.equal(await app.evaluate(({ app }) => app.scheduledUsageDelay), 15 * 60_000);
  assert.equal(await app.evaluate(({ app }) => app.automaticCalls.length), 2);
  assert.ok(await app.evaluate(({ app }) => app.automaticCalls.every(call => !call.visible)));
  await page.waitForFunction(() => state.profiles.filter(profile => profile.usage?.remaining === 123).length === 2);
  await app.close(); app = null;
  page = await launch();
  await page.waitForFunction(() => document.querySelector('#count').textContent === '4');
  assert.equal(await interval().inputValue(), '15');
  await page.locator('#refresh-all').click();
  assert.equal(await page.locator('#usage-list input:checked').count(), 1);
  assert.equal(await page.locator('#usage-list input:checked').getAttribute('data-id'), selected);
  await page.locator('#usage-all').check();
  await page.locator('#cancel-usage').click();
  assert.deepEqual(await app.evaluate(({ app }) => app.usageCalls), []);
  await page.locator('#refresh-all').click();
  assert.equal(await page.locator('#usage-list input:checked').count(), 1);
  assert.deepEqual(errors, []);
  console.log('Usage selection passed: selected-only requests, disabled entries, select/clear, cancel, portable persistence and settings preservation');
} finally {
  await app?.close();
  await fs.rm(temp, { recursive: true, force: true });
}
