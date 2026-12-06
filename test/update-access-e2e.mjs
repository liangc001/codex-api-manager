import { _electron as electron } from 'playwright';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { managerWindow } from './desktop-unlock.mjs';

const oldExe = path.resolve(process.argv[2] || 'dist/Codex-API-Manager.exe');
const newExe = path.resolve(process.argv[3] || 'dist-public-1.0.54/Codex-API-Manager.exe');
const oldRuntime = path.resolve(process.argv[4] || 'dist/win-unpacked/Codex API Manager.exe');
const newRuntime = path.resolve(process.argv[5] || 'dist-public-1.0.54/win-unpacked/Codex API Manager.exe');
const version = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8')).version;
const password = process.env.API_SWITCHBOARD_QA_UNLOCK_PASSWORD;
const emptyVpn = process.env.API_SWITCHBOARD_QA_EMPTY_VPN === '1';
if (!password) throw new Error('Supply the startup password in API_SWITCHBOARD_QA_UNLOCK_PASSWORD.');
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'switchboard-update-access-'));
const target = path.join(root, 'renamed-switchboard.exe'), data = path.join(root, 'data');
const env = { ...process.env, CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
  GEMINI_CLI_HOME: path.join(root, 'gemini-home'),
  CODEX_MANAGER_TEST_DATA: data, PORTABLE_EXECUTABLE_DIR: root, PORTABLE_EXECUTABLE_FILE: target };
delete env.ELECTRON_RUN_AS_NODE;
delete env.API_SWITCHBOARD_QA_UNLOCK_PASSWORD;
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
let app;
async function until(check) {
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    const result = await check().catch(() => false);
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  throw new Error('Isolated update did not finish in time.');
}
function stopTestCopy() {
  const script = String.raw`
    $all = @(Get-CimInstance Win32_Process)
    $owned = @($all | Where-Object { $_.ExecutablePath -eq $env:SWITCHBOARD_QA_EXE } | Select-Object -ExpandProperty ProcessId)
    do {
      $before = $owned.Count
      $owned += @($all | Where-Object { $_.ParentProcessId -in $owned -and $_.ProcessId -notin $owned } | Select-Object -ExpandProperty ProcessId)
    } while ($owned.Count -gt $before)
    foreach ($pidToStop in $owned) { Stop-Process -Id $pidToStop -ErrorAction SilentlyContinue }
  `;
  execFileSync(path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { env: { ...process.env, SWITCHBOARD_QA_EXE: target }, windowsHide: true, stdio: 'ignore' });
}
try {
  await fs.copyFile(oldExe, target);
  app = await electron.launch({ executablePath: oldRuntime, env, timeout: 60000 });
  const page = await managerWindow(app, password);
  await page.waitForFunction(() => document.querySelector('#count')?.textContent === '0');
  await page.locator('#close-guide').click();
  const oldInterval = page.locator('#usage-refresh-minutes');
  const verifyHomepageInterval = await oldInterval.count() > 0 && version === '1.0.73';
  if (verifyHomepageInterval) {
    await page.locator('#settings').click();
    await oldInterval.selectOption('15');
    await page.locator('#save-settings').click();
    await page.waitForFunction(() => document.querySelector('#settings-notice').textContent === '已保存');
    await page.locator('#close-settings').click();
  }
  await page.evaluate(async () => {
    const profile = await window.codexManager.request('save', { name: 'Update fixture', url: 'https://update.example.invalid/v1',
      key: 'synthetic-update-key', model: 'fixture-model', effort: 'high', adapter: 'none' });
    if (profile.error) throw new Error(profile.error);
    const state = await window.codexManager.request('state');
    await window.codexManager.request('switch', { id: state.profiles[0].id });
    await window.codexManager.request('monitor', { enabled: true });
    await load();
  });
  const before = hash(await fs.readFile(path.join(data, 'profiles.json')));
  const keyBefore = hash(await fs.readFile(path.join(data, 'secrets.key')));
  const preserved = new Map();
  const retainedFiles = [
    ['backups/update-preserve.enc', Buffer.from('synthetic backup')],
    ['links.json', Buffer.from(JSON.stringify({ version: 1, links: [
      { id: 'fixture-home', name: 'Preserved shortcut', url: 'https://example.invalid/', group: 'tools', pinned: true, note: '' },
    ] }))],
  ];
  await app.evaluate(async ({ app }, directory) => {
    const req = process.mainModule.require, base = app.getAppPath();
    const { GeminiAccounts } = req(base + '/gemini.mjs');
    const { portableCodec } = req(base + '/portable.mjs');
    const accounts = new GeminiAccounts({ dataDir: directory, codec: await portableCodec(directory),
      home: req('node:path').join(directory, 'gemini-fixture'), environment: {} });
    await accounts.init();
    await accounts.saveAccount({ email: 'preserved-google@example.invalid', credentials: { refresh_token: 'synthetic-google-update-token' } }, 'Preserved Google');
    const { AgyAccounts } = req(base + '/agy.mjs');
    const agy = new AgyAccounts({ dataDir: directory, codec: await portableCodec(directory), credentials: { owner: async () => 'fixture-owner' } });
    await agy.init();
    await agy.saveEntry({ blob: Buffer.from(JSON.stringify({ auth_method: 'consumer', id_token_email: 'preserved-agy@example.invalid',
      token: { refresh_token: 'synthetic-agy-update-token' } })).toString('base64'), userName: 'antigravity', comment: '', alias: '', persist: 2, flags: 0 }, 'Preserved agy');
  }, data);
  retainedFiles.push(['gemini-accounts.enc', await fs.readFile(path.join(data, 'gemini-accounts.enc'))]);
  retainedFiles.push(['agy-accounts.enc', await fs.readFile(path.join(data, 'agy-accounts.enc'))]);
  if (!emptyVpn) retainedFiles.push(
    ['vpn/data/portable.key', crypto.randomBytes(32)],
    ['vpn/data/clash.protected', crypto.randomBytes(96)],
    ['vpn/data/preferences.json', Buffer.from('{"AutoConnect":false,"LastMode":"app"}')],
    ['vpn/cores/fixture-marker.txt', Buffer.from('synthetic core directory marker')],
  );
  for (const [name, bytes] of retainedFiles) {
    const file = path.join(data, name);
    await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, bytes);
    preserved.set(file, hash(bytes));
  }
  await app.evaluate(({ app }, { replacement, version }) => {
    const req = process.mainModule.require;
    const { Updater } = req(app.getAppPath() + '/updater.mjs');
    Updater.prototype.check = async function() {
      const bytes = req('node:fs').readFileSync(replacement);
      this.release = { version, url: 'https://github.com/liangc001/codex-api-manager/releases/download/v' + version + '/Codex-API-Manager.exe',
        size: bytes.length, digest: req('node:crypto').createHash('sha256').update(bytes).digest('hex') };
      this.fetcher = async () => new Response(bytes);
      this.status.phase = 'available'; this.status.latestVersion = version;
      return this.state();
    };
  }, { replacement: newExe, version });
  await page.locator('#settings').click();
  await page.locator('#check-update').click();
  await page.waitForFunction(async () => (await window.codexManager.request('update-status')).phase === 'available');
  await page.locator('#close-settings').click();
  const closed = app.waitForEvent('close', { timeout: 90000 });
  await page.locator('#install-update').click();
  await closed; app = null;
  const expected = hash(await fs.readFile(newExe));
  await until(async () => hash(await fs.readFile(target)) === expected);
  await until(async () => {
    const updates = path.join(data, 'cache/updates');
    for (const entry of await fs.readdir(updates)) {
      const result = JSON.parse((await fs.readFile(path.join(updates, entry, 'result.json'), 'utf8').catch(() => '{}')).replace(/^\uFEFF/, ''));
      if (result.status === 'installed') return true;
    }
    return false;
  });
  assert.equal(hash(await fs.readFile(path.join(data, 'profiles.json'))), before);
  assert.equal(hash(await fs.readFile(path.join(data, 'secrets.key'))), keyBefore);
  for (const [file, checksum] of preserved) assert.equal(hash(await fs.readFile(file)), checksum, 'Updater changed a preserved data file.');
  assert.doesNotMatch(await fs.readFile(path.join(root, 'codex/config.toml'), 'utf8'), /127\.0\.0\.1/);
  stopTestCopy();
  app = await electron.launch({ executablePath: newRuntime, env, timeout: 60000 });
  const main = await managerWindow(app, password);
  const google = await main.evaluate(() => window.codexManager.request('state', { client: 'gemini' }));
  assert.equal(google.accounts[0].email, 'preserved-google@example.invalid');
  assert.ok(!JSON.stringify(google).includes('synthetic-google-update-token'));
  await main.waitForFunction(() => document.querySelector('#count')?.textContent === '1');
  if (verifyHomepageInterval) {
    assert.equal(await main.getByRole('combobox', { name: '额度自动刷新间隔' }).inputValue(), '15');
    console.log('The refresh interval saved in Settings is preserved on the new homepage.');
  }
  await main.locator('#quick-links-list').getByRole('link', { name: /Preserved shortcut/ }).waitFor();
  if (emptyVpn) {
    await main.locator('#vpn-controls').waitFor();
    assert.equal(await main.locator('#vpn-setup, #vpn-import').count(), 0);
    for (const file of ['data/portable.key', 'cores/mihomo.exe', 'cores/sing-box.exe'])
      assert.ok((await fs.stat(path.join(data, 'vpn', file))).size > 0);
  }
  assert.equal((await main.evaluate(() => window.codexManager.request('login-status'))).remembered, true);
  assert.equal(hash(await fs.readFile(path.join(data, 'secrets.key'))), keyBefore);
  for (const [file, checksum] of preserved) assert.equal(hash(await fs.readFile(file)), checksum, 'Startup changed a preserved data file.');
  console.log('Real upgrade to ' + version + ' passed: same EXE path, checksum, restart, API/key/backup preserved, ' +
    (emptyVpn ? 'VPN automatically installed without import' : 'existing VPN data preserved') + ', password unlock and automatic login.');
} finally {
  await app?.close();
  stopTestCopy();
  await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
