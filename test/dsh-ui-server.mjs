import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { Manager } from '../core.mjs';
import { DshManager, dshProfile } from '../dsh.mjs';
import { ClaudeManager } from '../claude.mjs';
import { MonitorController } from '../monitor.mjs';
import { portableCodec } from '../portable.mjs';
import { TransferService } from '../transfer.mjs';
import { diagnosticReport } from '../support.mjs';
import YAML from 'yaml';
import { fixture } from './fixtures/dsh-profile.mjs';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'switchboard-ui-'));
const source = path.resolve(import.meta.dirname, '..'), dataDir = path.join(root, 'data');
const codec = await portableCodec(dataDir);
const managers = {
  codex: new Manager({ dataDir, codexHome: path.join(root, 'codex'), codec }),
  claude: new ClaudeManager({ dataDir, claudeHome: path.join(root, 'claude'), codec }),
  dsh: new DshManager({ dataDir, dshHome: path.join(root, 'dsh'), profile: 'desktop', codec }),
};
// Never permit an accidental production home in this fixture.
for (const manager of Object.values(managers)) if (!path.resolve(manager.home).startsWith(root + path.sep)) throw new Error('Unsafe fixture home');
const bundleDir = path.join(path.dirname(managers.dsh.configPath), 'node_modules/@fixture/base');
await fs.mkdir(bundleDir, {recursive:true});
await fs.writeFile(path.join(path.dirname(managers.dsh.configPath), 'package.json'), JSON.stringify({dsh:{profile:{bundles:['@fixture/base']}}}));
await fs.writeFile(path.join(bundleDir,'package.json'), JSON.stringify({dsh:{bundle:{patch:'./cordis.patch.yml'}}}));
await fs.writeFile(path.join(bundleDir,'cordis.patch.yml'), YAML.stringify([{insert:YAML.parse(fixture.patch)}]));
for (const manager of Object.values(managers)) await manager.init();
await fs.mkdir(path.dirname(managers.dsh.configPath), { recursive: true });
async function restoreDsh() {
  await fs.writeFile(managers.dsh.configPath, fixture.patch);
  await fs.writeFile(managers.dsh.credentialsPath, fixture.credentials);
}
await restoreDsh();
await managers.codex.save({ name: 'Codex Fixture', url: 'https://codex.example/v1', key: 'fake-codex-key', model: 'fixture-codex', effort: 'high', adapter: 'none' });
await managers.codex.switchTo(managers.codex.store.profiles[0].id);
await managers.claude.save({ name: 'Claude Fixture', url: 'https://claude.example', key: 'fake-claude-key', model: 'fixture-claude', auth: 'api-key', adapter: 'none' });
const controller = new MonitorController(managers.codex);
const metrics = () => controller.monitor.summary();
const settings = { theme: 'light', interfaceMode: 'full', startupInterfaceMode: 'remember', usageRefreshMinutes: 0, logging: false, retentionDays: 7,
  dataDir, logDir: path.join(root, 'logs'), settingsFile: path.join(root, 'settings.json'), autoSessionRepair: false };
const storage = { settings, logDir: settings.logDir, tail: Promise.resolve() };
const transfers = {
  codex: new TransferService(managers.codex, controller.monitor),
  claude: new TransferService(managers.claude, null),
  dsh: new TransferService(managers.dsh, null, { format: 'dsh-api-manager', validate: dshProfile,
    serialize: ({ name, url, model }) => ({ name, url, model }) }),
};
const calls = [], modelRequests = [];
let exported, lastDiagnostic;
const fakeNetwork = async (url, options) => {
  modelRequests.push({ url, method: options.method, hasFixtureKey: options.headers['x-api-key']?.startsWith('fake-') === true });
  return options.method === 'GET' ? Response.json({ data: [{ id: 'fixture-a' }, { id: 'fixture-b' }] })
    : Response.json({ type: 'message', content: [{ type: 'text', text: 'fixture' }] });
};
async function ipc(route, input = {}) {
  if (route === 'tunnel-list') return { rows: await managers.dsh.tunnels() };
  if (route === 'tunnel-save') { await managers.dsh.saveTunnel(input); return {}; }
  const client = input.client || 'codex', manager = managers[client];
  calls.push({ route, client });
  if (route === 'model-catalog') return { result: JSON.parse(await fs.readFile(path.join(source, 'assets/model-reference.json'), 'utf8')) };
  if (route === 'model-reference') return { result: null };
  if (route === 'local-history') {
    const date = new Intl.DateTimeFormat('sv-SE').format(new Date());
    return { result: [{ date, tokens: 101, cost: 1 }] };
  }
  if (route === 'export-usage' && input.rows.length === 3) return { ok: true };
  if (route === 'local-skills') return { skills: [{ name: 'fixture', client: 'codex' }], unavailable: [] };
  if (route === 'copy-skill' && input.target === 'claude') return { canceled: true };
  if (route === 'vpn-overview') return { result: { imported: true, connected: true, busy: false, phase:'connected',
    mode: 'system', regions: [{code:'auto', label:'自动选择'}], requestedRegion:'auto', country:'US', healthy:true,
    latencyMs: 124, exitIp:'192.0.2.10', systemRoute:'已生效', proxyPort:10839 } };
  if (route === 'startup-settings') return { enabled: false, supported: false, connectVpn: false };
  if (route === 'login-status') return { enabled: false, remembered: false };
  if (route === 'update-status') return { phase: 'idle', currentVersion: 'fixture', canInstall: false };
  if (route === 'update-completion-notice') return {};
  if (route === 'auto-session-repair-status') return { enabled: false, phase: 'off', message: '未开启', blockers: [], target: 'codex_api_manager', counts: null };
  if (route === 'links') return { links: [], groups: [] };
  if (route === 'window-dialog' || route === 'hide-to-tray') return { ok: true };
  if (route === 'codex-installation') return { installed: true, phase: 'installed', version: 'fixture' };
  if (route === 'codex-status') return { running: false };
  if (route === 'restart-codex') return { canceled: true };
  if (route === 'interface-mode') { settings.interfaceMode = input.mode; return { mode: input.mode }; }
  if (!manager) throw new Error('Unsupported fixture client');
  const result = async fn => ({ ok: true, result: await manager.exclusive(fn) });
  if (route === 'state') return { ...await manager.state(), settings, cacheDir: path.join(root, 'cache'), monitor: client === 'dsh' ? null : metrics() };
  if (route === 'metrics') return metrics();
  if (route === 'save') return result(() => manager.save(input));
  if (route === 'read-key') return result(async () => ({ key: await manager.readKey(input.id) }));
  if (route === 'switch') return result(() => manager.switchTo(input.id));
  if (route === 'restore') return result(() => manager.restore());
  if (route === 'retry-dsh-recovery') return result(() => manager.retryRecovery());
  if (route === 'switch-official' && client === 'codex') return result(() => controller.switchOfficial());
  if (route === 'import') return result(() => manager.importCurrent());
  if (route === 'cancel-models') { manager.cancelModels?.(); return { ok: true }; }
  if (route === 'list-models') return result(() => manager.listModels(input, fakeNetwork));
  if (route === 'test-connection') return result(() => manager.testConnection(input.id, fakeNetwork));
  if (route === 'favorite') return result(() => manager.setFavorite(input.id, input.favorite));
  if (route === 'preview-import') {
    const bundle = exported || { format: 'dsh-api-manager', version: 1, profiles: [{ name: 'Imported fixture', url: 'https://imported.example/v1', model: 'fixture-imported', key: 'fake-imported-key' }] };
    return { preview: transfers[client].preview(JSON.stringify(bundle), 'fixture-import.json') };
  }
  if (route === 'apply-import') return result(() => transfers[client].apply(input));
  if (route === 'discard-import') { transfers[client].discard(); return { ok: true }; }
  if (route === 'export-profiles') return result(async () => { exported = await transfers[client].exportBundle(input.ids); return { count: exported.profiles.length }; });
  if (route === 'export-diagnostics') {
    lastDiagnostic = await diagnosticReport(manager, storage, { enabled: false }, 'fixture');
    return { ok: true };
  }
  if (route === 'delete') return result(() => manager.remove(input.id));
  throw new Error('Unexpected fixture route: ' + route);
}
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png' };
const server = http.createServer(async (req, res) => {
  try {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (req.method === 'POST') {
      let body = ''; for await (const chunk of req) { body += chunk; if (body.length > 64000) throw new Error('Oversized fixture request'); }
      const input = JSON.parse(body || '{}');
      let output;
      if (pathname === '/fixture-ipc') output = await ipc(input.route, input.input);
      else if (pathname === '/fixture-control') {
        if (input.action === 'malformed') await fs.writeFile(managers.dsh.configPath, '[invalid YAML');
        else if (input.action === 'restore') await restoreDsh();
        else if (input.action === 'clear') { managers.dsh.store.profiles = []; await managers.dsh.persist(); }
        else if (input.action === 'shutdown') { output = { ok: true }; setTimeout(shutdown, 100); }
        else throw new Error('Unknown fixture action');
        output ??= { ok: true };
      } else throw new Error('Unknown fixture endpoint');
      res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(output)); return;
    }
    if (pathname === '/fixture-observe') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ calls, modelRequests, exportedCount: exported?.profiles.length, exportedKeyIncluded: !!exported?.profiles.every(p => p.key?.startsWith('fake-')),
        diagnosticSecretFree: lastDiagnostic ? !JSON.stringify(lastDiagnostic).includes('fake-') : null })); return;
    }
    const file = pathname === '/lucide.js' ? path.join(source, 'node_modules/lucide/dist/umd/lucide.js')
      : path.join(source, 'public', pathname === '/' ? 'index.html' : pathname);
    const allowed = path.join(source, 'public') + path.sep;
    if (!path.resolve(file).startsWith(allowed) && !file.endsWith(path.join('lucide', 'dist', 'umd', 'lucide.js'))) throw new Error('Invalid fixture path');
    res.setHeader('Content-Type', mime[path.extname(file)] || 'application/octet-stream');
    res.end(await fs.readFile(file));
  } catch (error) {
    res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ error: error.message }));
  }
});
let stopping = false;
async function shutdown() {
  if (stopping) return; stopping = true;
  for (const transfer of Object.values(transfers)) transfer.discard();
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  if (!path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep) || !path.basename(root).startsWith('switchboard-ui-')) throw new Error('Unsafe cleanup');
  await fs.rm(root, { recursive: true, force: true });
}
process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
await new Promise(resolve => server.listen(Number(process.env.DSH_UI_PORT || 48763), '127.0.0.1', resolve));
console.log('Isolated UI fixture ready');
