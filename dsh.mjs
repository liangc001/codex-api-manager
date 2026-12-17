import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { isIPv4 } from 'node:net';
import { Manager, atomicWrite, normalizeUrl } from './core.mjs';
import { parseYaml, readDshConnection, applyDshConnection } from './dsh-yaml.mjs';
import { FileTransaction, fileDigest } from './file-transactions.mjs';
import { loadDshLayers } from './dsh-layers.mjs';
import { openForward, localToken } from './dsh-ssh.mjs';
import { queryModels } from './models.mjs';

const read = file => fs.readFile(file, 'utf8').catch(e => { if (e.code === 'ENOENT') return null; throw e; });
const value = x => typeof x === 'string' ? x.trim() : '';
const emptyConnection = () => ({ baseURL: '', model: '', key: '', models: [] });
export function normalizeDshUrl(input) {
  if (typeof input !== 'string' || input.length > 2000) throw new Error('请输入有效的 HTTPS 地址。');
  let url;
  try { url = normalizeUrl(input.trim()); } catch { throw new Error('请输入有效的 HTTPS 地址。'); }
  return new URL(url).pathname.endsWith('/v1') ? url : url + '/v1';
}
export function dshProfile(input) { return validateFields(input, normalizeDshUrl(input.url)); }
function validateFields(input, url) {
  const result = { name: value(input.name), url, model: value(input.model), key: value(input.key) };
  if (!result.name || result.name.length > 80 || !result.model || result.model.length > 100 || /[\r\n\0]/.test(result.model)) throw new Error('请输入有效的名称和模型 ID。');
  if (result.key.length > 8192 || /[^\x21-\x7e]/.test(result.key)) throw new Error('Key 格式无效。');
  if (input.reasoningEffort) {
    if (!['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(input.reasoningEffort)) throw new Error('推理强度无效。');
    result.reasoningEffort = input.reasoningEffort;
  }
  for (const field of ['contextWindow', 'maxTokens']) if (input[field] !== undefined && input[field] !== null) {
    if (!Number.isSafeInteger(Number(input[field])) || Number(input[field]) <= 0 || Number(input[field]) > 10_000_000) throw new Error('模型能力参数无效。');
    result[field] = Number(input[field]);
  }
  if (input.inputModalities !== undefined) {
    if (!Array.isArray(input.inputModalities) || !input.inputModalities.length || input.inputModalities.some(v => !['text', 'image', 'audio', 'video'].includes(v))) throw new Error('模型输入类型无效。');
    result.inputModalities = [...new Set(input.inputModalities)];
  }
  return result;
}
function buildModels(existing, profile) {
  const models = Array.isArray(existing) ? existing.map(model => ({ ...model })) : [];
  const index = models.findIndex(model => model.id === profile.model);
  const model = { ...(models[index] ?? {}), id: profile.model, name: models[index]?.name || profile.model,
    contextWindow: profile.contextWindow ?? models[index]?.contextWindow ?? 32768,
    maxTokens: profile.maxTokens ?? models[index]?.maxTokens ?? 4096,
    inputModalities: profile.inputModalities ?? models[index]?.inputModalities ?? ['text'] };
  if (index >= 0) models[index] = model; else models.push(model);
  return models;
}

export class DshManager extends Manager {
  constructor({ dshHome = process.env.DSH_HOME || process.env.DSH_CONFIG_DIR || path.join(os.homedir(), '.dsh'), profile = process.env.DSH_PROFILE || 'desktop', bundleRoots = [], ...options }) {
    if (!/^[\w.-]+$/.test(profile) || ['.', '..'].includes(profile)) throw new Error('DSH profile 名称无效。');
    super({ ...options, codexHome: path.resolve(dshHome) });
    this.storePath = path.join(this.dataDir, 'dsh-profiles.json');
    this.configPath = path.join(this.home, 'profiles', profile, 'cordis.patch.yml');
    this.credentialsPath = path.join(this.home, '.credentials.yaml');
    this.bundleRoots = bundleRoots;
    this.transaction = new FileTransaction(this, 'dsh', [this.configPath, this.credentialsPath]);
  }
  async init() {
    await super.init();
    this.configureTransaction(await this.readDocs());
    const legacy = await fs.readdir(path.join(this.dataDir, 'dsh-txn')).catch(e => { if (e.code === 'ENOENT') return []; throw e; });
    if (legacy.some(name => name.endsWith('.enc'))) {
      this.legacyRecovery = true;
      this.transaction.status = { resolved: false, message: '存在旧版 DSH 恢复记录，请先核对原配置；未覆盖任何文件。' };
    } else await this.transaction.recover();
    if (this.transaction.status?.resolved !== false && this.store.profiles.some(p => p.encryptedSsh)) {
      const { connection } = await this.readDocs();
      const p = await this.forwardProfile(connection);
      if (p) this.forward = await this.startForward(p).catch(() => null);
    }
  }
  async forwardProfile(connection) {
    for (const p of this.store.profiles) {
      if (p.encryptedSsh && p.url === connection.baseURL &&
          localToken(p, await this.readKey(p.id)) === connection.key) return p;
    }
  }
  async startForward(p) {
    if (this.forward?.id === p.id && this.forward.listening()) return this.forward;
    const config = JSON.parse(await this.codec.decrypt(p.encryptedSsh));
    return openForward(p, await this.readKey(p.id), config);
  }
  async withForward(p, action, commit = false) {
    const next = p?.encryptedSsh ? await this.startForward(p) : null;
    try {
      if (next && commit) {
        const models = await queryModels(p.url, next.token, fetch, undefined, { dsh: true, localForward: true });
        if (!models.includes(p.model)) throw new Error('SSH 服务没有返回所选模型。');
      }
      const result = await action(next);
      if (commit && this.forward !== next) {
        this.forward?.close();
        this.forward = next;
      }
      return result;
    } finally { if (next && next !== this.forward) next.close(); }
  }
  async readDocs() {
    const [patchRaw, credentialsRaw] = await Promise.all([read(this.configPath), read(this.credentialsPath)]);
    let patchDoc, credentialsDoc, connection = emptyConnection(), configError = '', layers = { layers: [], homeRows: [], guarded: [] };
    try {
      layers = await loadDshLayers(path.dirname(this.configPath), this.home, typeof this.bundleRoots === 'function' ? await this.bundleRoots() : this.bundleRoots);
      patchDoc = parseYaml(patchRaw); credentialsDoc = parseYaml(credentialsRaw);
      connection = readDshConnection({ baseLayers: layers.layers, homeRows: layers.homeRows, patchDoc, credentialsDoc });
    } catch (e) { configError = e.code ? '无法读取 DSH 配置。' : e.message; }
    return { patchRaw, credentialsRaw, patchDoc, credentialsDoc, baseLayers: layers.layers, homeRows: layers.homeRows, guarded: layers.guarded, connection, configError };
  }
  configureTransaction(docs) {
    const files = [this.configPath, this.credentialsPath, ...docs.guarded.map(row => row.file)];
    if (JSON.stringify(files) === JSON.stringify(this.transaction.files)) return;
    const status = this.transaction.status;
    this.transaction = new FileTransaction(this, 'dsh', files);
    this.transaction.status = status;
  }
  async current() {
    const { patchRaw, connection, configError } = await this.readDocs();
    if (configError) throw new Error(configError);
    return { text: patchRaw ?? '', config: {}, url: connection.baseURL, key: connection.key, model: connection.model, effort: connection.reasoningEffort };
  }
  async state() {
    const { patchRaw, credentialsRaw, guarded, connection, configError } = await this.readDocs();
    let currentUrl = '';
    try { currentUrl = normalizeDshUrl(connection.baseURL); } catch {}
    const profiles = [];
    for (const { encryptedKey, encryptedSsh, ...p } of this.store.profiles) {
      const key = encryptedKey ? await this.codec.decrypt(encryptedKey) : '';
      const matches = encryptedSsh ? this.forward?.id === p.id && connection.baseURL === p.url && localToken(p, key) === connection.key
        : currentUrl === p.url && key === connection.key;
      const active = !configError && connection.model === p.model && key && matches;
      profiles.push({ ...p, adapter: 'none', active: !!active && !profiles.some(row => row.active), hasKey: !!encryptedKey, connectionTest: this.connectionTests.get(p.id) });
    }
    const backup = this.store.lastBackup, recovery = this.transaction.status;
    return { profiles, current: { url: connection.baseURL, model: connection.model, provider: connection.provider, needsLegacySync: false },
      configError: recovery?.resolved === false ? recovery.message : configError, configDir: this.home, dataDir: this.dataDir,
      canRestore: !configError && recovery?.resolved !== false && !!backup && backup.origin === this.origin && backup.hash === fileDigest([patchRaw, credentialsRaw, ...guarded.map(row => row.text)]),
      dshRecovery: recovery, activation: 'reload-unverified', conflicts: [] };
  }
  async save(input) {
    const existing = this.store.profiles.find(p => p.id === input.id);
    if (input.id && !existing) throw new Error('API 不存在。');
    const { key, ...profile } = existing?.encryptedSsh ? validateFields(input, existing.url) : dshProfile(input);
    if (existing?.encryptedSsh) {
      if (input.url !== existing.url || key && key !== await this.readKey(existing.id)) throw new Error('SSH 连接的地址和密钥由本机管理。');
      Object.assign(profile, { encryptedSsh: existing.encryptedSsh,
        contextWindow: existing.contextWindow, maxTokens: existing.maxTokens, inputModalities: existing.inputModalities });
    }
    if (!key && (!existing?.encryptedKey || profile.url !== existing.url)) throw new Error('请填写此 API 的 Key；修改地址时需要重新填写。');
    const next = { ...profile, id: existing?.id || crypto.randomUUID(), favorite: existing?.favorite === true, encryptedKey: key ? await this.codec.encrypt(key) : existing.encryptedKey };
    const previous = this.store;
    this.store = { ...previous, profiles: existing ? previous.profiles.map(p => p === existing ? next : p) : [...previous.profiles, next] };
    try { await this.persist(); } catch (e) { this.store = previous; throw e; }
    this.connectionTests.delete(next.id);
  }
  async tunnels() {
    const rows = [];
    for (const p of this.store.profiles.filter(p => p.encryptedSsh)) {
      const { alias, host, port, localPort } = JSON.parse(await this.codec.decrypt(p.encryptedSsh));
      rows.push({ id: p.id, name: p.name, model: p.model, alias, host, port, localPort,
        listening: this.forward?.id === p.id && this.forward.listening() });
    }
    return rows;
  }
  async saveTunnel(input) {
    const existing = this.store.profiles.find(p => p.id === input.id);
    if (input.id && !existing?.encryptedSsh) throw new Error('隧道不存在。');
    if (existing && (this.forward?.id === existing.id || (await this.readDocs()).connection.baseURL === existing.url))
      throw new Error('请先切换到其他 DSH 连接，再编辑当前隧道。');
    const alias = value(input.alias), host = value(input.host), port = Number(input.port), localPort = Number(input.localPort);
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(alias) || !isIPv4(host) ||
        ![port,localPort].every(n => Number.isInteger(n) && n >= 1024 && n <= 65535))
      throw new Error('请检查 SSH 别名、目标 IPv4 和端口（1024–65535）。');
    const url = 'http://127.0.0.1:' + localPort + '/v1';
    if (this.store.profiles.some(p => p !== existing && p.url === url)) throw new Error('本地端口已分配给其他隧道。');
    const { name, model, key } = validateFields(input, url);
    const old = existing && JSON.parse(await this.codec.decrypt(existing.encryptedSsh));
    if (!key && (!old || old.alias !== alias || old.host !== host || old.port !== port))
      throw new Error('新建或更换 SSH 目标时需要填写 API Key。');
    const next = { ...existing, id: existing?.id || crypto.randomUUID(), name, model, url,
      encryptedKey: key ? await this.codec.encrypt(key) : existing.encryptedKey,
      encryptedSsh: await this.codec.encrypt(JSON.stringify({ alias, host, port, localPort })) };
    const before = this.store;
    this.store = { ...before, profiles: existing ? before.profiles.map(p => p === existing ? next : p) : [...before.profiles, next] };
    try { await this.persist(); } catch (e) { this.store = before; throw e; }
    this.connectionTests.delete(next.id);
  }
  cancelModels() { this.modelQuery?.abort(); }
  async retryRecovery() {
    if (this.legacyRecovery) throw new Error(this.transaction.status.message);
    this.configureTransaction(await this.readDocs());
    const status = await this.transaction.recover();
    if (status?.resolved === false) throw new Error(status.message);
    return { resolved: true };
  }
  async listModels(input, fetcher) {
    const ssh = this.store.profiles.find(p => p.id === input.id && p.encryptedSsh);
    if (ssh && input.url === ssh.url) {
      this.cancelModels();
      const task = this.modelQuery = new AbortController();
      try {
        return await this.withForward(ssh, f => queryModels(ssh.url, f.token, fetch, undefined,
          { dsh: true, localForward: true, signal: task.signal }));
      } finally { if (this.modelQuery === task) this.modelQuery = null; }
    }
    const url = normalizeDshUrl(input.url);
    let key = value(input.key);
    if (!key && input.id) {
      const profile = this.store.profiles.find(p => p.id === input.id);
      if (!profile || profile.url !== url) throw new Error('修改地址后请重新填写 Key，避免发送原密钥。');
      key = await this.readKey(input.id);
    }
    this.cancelModels();
    const task = new AbortController(); this.modelQuery = task;
    try {
      const { queryModels } = await import('./models.mjs');
      return await queryModels(url, key, fetcher, undefined, { dsh: true, signal: task.signal });
    } finally { if (this.modelQuery === task) this.modelQuery = null; }
  }
  async importCurrent() {
    const { connection, configError } = await this.readDocs();
    if (configError) throw new Error(configError);
    if (!connection.baseURL || !connection.key) return false;
    if (await this.forwardProfile(connection)) return true;
    const url = normalizeDshUrl(connection.baseURL), key = connection.key, model = connection.model;
    const currentModel = connection.models?.find(m => m?.id === model);
    let existing;
    for (const p of this.store.profiles) if (p.url === url && await this.readKey(p.id) === key) { existing = p; break; }
    let name = new URL(url).hostname;
    for (let n = 2; this.store.profiles.some(p => p.url === url && p.name === name); n++) name = new URL(url).hostname + ' (' + n + ')';
    await this.save({ id: existing?.id, name: existing?.name || name, url, key, model, reasoningEffort: connection.reasoningEffort,
      contextWindow: currentModel?.contextWindow, maxTokens: currentModel?.maxTokens, inputModalities: currentModel?.inputModalities });
    return true;
  }
  async switchTo(id) {
    if (this.legacyRecovery) throw new Error(this.transaction.status.message);
    const profile = this.store.profiles.find(p => p.id === id);
    if (!profile?.encryptedKey) throw new Error('请选择已保存 Key 的 DSH API。');
    return this.withForward(profile, async f => this.applyProfile(profile, f?.token ?? await this.readKey(id)), true);
  }
  async applyProfile(profile, key) {
    const docs = await this.readDocs();
    if (docs.configError) throw new Error(docs.configError);
    if (!docs.patchDoc && !docs.baseLayers.length) throw new Error('找不到 DSH 配置，请先在 DSH 中配置 API。');
    const patchDoc = docs.patchDoc || parseYaml('[]\n');
    if (!docs.credentialsDoc) throw new Error('缺少 DSH 凭据库，请先在 DSH 中完成一次 API 配置；不会重建原凭据库。');
    const managedRef = 'API_SWITCHBOARD_DSH_' + crypto.createHash('sha256').update(this.configPath + '|' + docs.connection.llmId).digest('hex').slice(0, 16).toUpperCase();
    applyDshConnection({ ...docs, patchDoc, key, managedRef, baseURL: profile.encryptedSsh ? profile.url : normalizeDshUrl(profile.url),
      models: buildModels(docs.connection.models, profile), model: profile.model,
      reasoningEffort: profile.reasoningEffort || docs.connection.reasoningEffort || 'max' });
    this.configureTransaction(docs);
    const before = [docs.patchRaw, docs.credentialsRaw, ...docs.guarded.map(row => row.text)];
    const after = [patchDoc.toString(), docs.credentialsDoc.toString(), ...docs.guarded.map(row => row.text)];
    if (after.every((text, i) => text === before[i])) return { activation: 'reload-unverified' };
    const file = 'dsh-' + crypto.randomUUID() + '.enc';
    await atomicWrite(path.join(this.dataDir, 'backups', file), await this.codec.encrypt(JSON.stringify({ version: 3, before, scope: this.transaction.scope })));
    await this.transaction.run(before, after, { ...this.store, lastBackup: { file, hash: fileDigest(after), origin: this.origin } });
    return { activation: 'reload-unverified' };
  }
  async restore() {
    if (this.legacyRecovery) throw new Error(this.transaction.status.message);
    const backup = this.store.lastBackup;
    if (!backup || backup.origin !== this.origin) throw new Error('没有可在本机撤销的 DSH 切换。');
    this.configureTransaction(await this.readDocs());
    const current = await this.transaction.snapshot();
    if (fileDigest(current) !== backup.hash) throw new Error('DSH 配置已被其他程序修改，无法撤销。');
    const snapshot = JSON.parse(await this.codec.decrypt(await fs.readFile(path.join(this.dataDir, 'backups', backup.file), 'utf8')));
    if (snapshot.version !== 3 || snapshot.scope !== this.transaction.scope || !Array.isArray(snapshot.before) || snapshot.before.length !== current.length) throw new Error('旧版备份格式不受支持，请核对后手动恢复。');
    await this.restoreForward(snapshot.before, () => this.transaction.run(current, snapshot.before, { ...this.store, lastBackup: null }, 'undo'));
  }
  async restoreForward(before, apply) {
    const docs = await this.readDocs();
    const previous = readDshConnection({ baseLayers: docs.baseLayers, homeRows: docs.homeRows,
      patchDoc: parseYaml(before[0]), credentialsDoc: parseYaml(before[1]) });
    const ssh = await this.forwardProfile(previous);
    if (!ssh && previous.baseURL?.startsWith('http://127.0.0.1:')) throw new Error('缺少原 SSH 配置，无法撤销。');
    await this.withForward(ssh, apply, true);
  }
  async testConnection(id, fetcher, signal) {
    const p = this.store.profiles.find(p => p.id === id);
    if (!p?.encryptedKey) throw new Error('请先填写此 API 的 Key。');
    const { dshTestConnection } = await import('./support.mjs');
    const result = p.encryptedSsh ? await this.withForward(p, f => dshTestConnection(p, f.token, fetch, signal))
      : await dshTestConnection(p, await this.codec.decrypt(p.encryptedKey), fetcher, signal);
    if (!signal?.aborted && this.store.profiles.includes(p)) this.connectionTests.set(id, result);
    return result;
  }
  async refresh(id) {
    const p = this.store.profiles.find(p => p.id === id);
    if (!p?.encryptedKey) throw new Error('请先填写此 API 的 Key。');
    const result = { status: 'unsupported', message: '此 DSH 连接暂不支持用量查询', checkedAt: new Date().toISOString() };
    await this.saveUsage(p, result); return result;
  }
}
