import { _electron as electron } from 'playwright';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { managerWindow } from './desktop-unlock.mjs';

const runtime = process.argv[2];
assert.ok(runtime, 'Supply the packaged Electron runtime.');
const { version, updateNotice } = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url)));
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'manager-update-completion-'));
const env = { ...process.env, PORTABLE_EXECUTABLE_DIR: root,
  CODEX_MANAGER_TEST_DATA: path.join(root, 'data'), CODEX_HOME: path.join(root, 'codex'),
  CLAUDE_CONFIG_DIR: path.join(root, 'claude'), GEMINI_CLI_HOME: path.join(root, 'gemini') };
delete env.ELECTRON_RUN_AS_NODE;
delete env.API_SWITCHBOARD_QA_UNLOCK_PASSWORD;

async function receipt(status) {
  const dir = path.join(root, 'data', 'cache', 'updates', randomUUID());
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'result.json');
  await fs.writeFile(file, JSON.stringify({ status, version }));
  return file;
}

let app;
const errors = [];
async function openWindow() {
  app = await electron.launch({ executablePath: path.resolve(runtime), env });
  const page = await managerWindow(app, process.env.API_SWITCHBOARD_QA_UNLOCK_PASSWORD);
  page.on('pageerror', error => errors.push(error.message));
  await page.waitForFunction(() => document.querySelector('#count').textContent === '0');
  const closeGuide = page.locator('#close-guide');
  if (await closeGuide.isVisible()) await closeGuide.click();
  return page;
}

try {
  const failed = await receipt('failed');
  let page = await openWindow();
  let toast = page.locator('#update-complete-toast');
  await page.evaluate(() => pollUpdate());
  assert.equal(await toast.isVisible(), false);
  const installed = await receipt('installed');
  await page.locator('#settings').focus();
  await toast.waitFor({ state: 'visible' });
  assert.equal(await toast.locator('strong').textContent(), '已更新至 ' + version);
  assert.equal(await toast.locator('p').textContent(), updateNotice.summary);
  assert.equal(await toast.getByRole('button').count(), 1);
  assert.equal(await page.locator('dialog[open]').count(), 0);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'settings');
  await fs.mkdir('test-output', { recursive: true });
  for (const width of [390, 1040]) {
    await page.setViewportSize({ width, height: 760 });
    assert.ok(await toast.evaluate(node => node.getBoundingClientRect().right <= innerWidth && node.scrollWidth <= node.clientWidth));
    await page.screenshot({ path: `test-output/update-completion-${width}.png` });
  }
  await toast.waitFor({ state: 'hidden', timeout: 10000 });
  await assert.rejects(fs.access(installed), { code: 'ENOENT' });
  await fs.access(failed);
  await app.close();

  page = await openWindow();
  toast = page.locator('#update-complete-toast');
  await page.evaluate(() => pollUpdate());
  assert.equal(await toast.isVisible(), false);
  await app.evaluate(({ app, shell }) => {
    shell.openExternal = async url => { app.notesUrl = url; };
  });
  await receipt('installed');
  await toast.getByRole('button').click();
  assert.equal(await app.evaluate(({ app }) => app.notesUrl),
    'https://github.com/liangc001/codex-api-manager/releases/tag/v' + version);
  await toast.waitFor({ state: 'hidden' });
  assert.deepEqual(errors, []);
  console.log('Packaged update notice: failed receipts ignored, no focus theft, auto-dismiss, one-time display and release link passed.');
} finally {
  await app?.close();
  await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
