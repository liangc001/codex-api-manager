import { _electron as electron } from 'playwright';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { managerWindow } from './desktop-unlock.mjs';
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'switchboard-startup-ui-'));
const env = { ...process.env, CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
  CODEX_MANAGER_TEST_DATA: path.join(root, 'data'), PORTABLE_EXECUTABLE_DIR: root, API_SWITCHBOARD_VPN_FIXTURE: '1' };
delete env.ELECTRON_RUN_AS_NODE;
let app;
try {
  app = await electron.launch({ args: ['.'], env });
  const page = await managerWindow(app), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.locator('#close-guide').click();
  await page.locator('#settings').click();
  const toggle = page.locator('#vpn-startup');
  await page.waitForFunction(() => !document.querySelector('#vpn-startup').disabled);
  assert.equal(await toggle.isChecked(), false);
  assert.equal(await page.locator('#startup-connect-vpn').isDisabled(), true);
  await toggle.check();
  await page.locator('#startup-status').filter({ hasText: '已开启' }).waitFor();
  assert.equal(await page.locator('#startup-connect-vpn').isChecked(), true);
  await page.locator('#startup-connect-vpn').uncheck();
  await page.waitForFunction(() => !document.querySelector('#startup-connect-vpn').disabled);
  assert.equal((await page.evaluate(() => api('state'))).settings.startupConnectVpn, false);
  await page.locator('#startup-connect-vpn').check();
  await page.waitForFunction(() => !document.querySelector('#startup-connect-vpn').disabled);
  await page.waitForTimeout(1600); // VPN refresh previously reset this checkbox.
  assert.equal(await toggle.isChecked(), true);
  await fs.mkdir('test-output', { recursive: true });
  await page.screenshot({ path: 'test-output/startup-settings-light.png' });
  await app.evaluate(({ app, ipcMain }) => {
    const handler = ipcMain._invokeHandlers.get('manager:request');
    app.startupQA = { fail: true, blocked: false };
    ipcMain.removeHandler('manager:request');
    ipcMain.handle('manager:request', async (event, route, data) => {
      if (route === 'startup-settings' && app.startupQA.blocked) return { supported: true, enabled: false, registered: true, blocked: true };
      if (route === 'startup-set') {
        await new Promise(resolve => setTimeout(resolve, 300));
        if (app.startupQA.fail) return { error: '开机启动未保存，请重试。' };
      }
      return handler(event, route, data);
    });
  });
  await toggle.uncheck();
  assert.equal(await toggle.isDisabled(), true);
  await page.locator('#startup-status').filter({ hasText: '未保存' }).waitFor();
  assert.equal(await toggle.isChecked(), true);
  await app.evaluate(({ app }) => { app.startupQA.fail = false; app.startupQA.blocked = true; });
  await page.locator('#startup-retry').click();
  await page.locator('#startup-status').filter({ hasText: 'Windows 禁用' }).waitFor();
  assert.equal(await toggle.isChecked(), false);
  assert.equal((await page.evaluate(() => api('state'))).settings.startupConnectVpn, true);
  await app.evaluate(({ app }) => { app.startupQA.blocked = false; });
  await toggle.check();
  await page.locator('#startup-status').filter({ hasText: '已开启' }).waitFor();
  await toggle.uncheck();
  await page.locator('#startup-status').filter({ hasText: '未开启' }).waitFor();
  assert.equal(await toggle.isChecked(), false);
  await page.locator('#close-settings').click();
  await page.locator('#settings').click();
  await page.locator('#startup-status').filter({ hasText: '未开启' }).waitFor();
  assert.equal(await toggle.isChecked(), false);
  assert.deepEqual(errors, []);
  console.log('Startup UI passed: no VPN setup required, immediate verified state, no poll reset, pending lock, failure rollback/retry and Windows-disabled recovery.');
} finally {
  await app?.close();
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
