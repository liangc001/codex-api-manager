import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { spawn } from 'node:child_process';
import { parseForESLint, getStaticTOMLValue } from 'toml-eslint-parser';

export function normalizeUrl(input) {
  const url = new URL(input);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || /https?:/i.test(url.pathname)) {
    throw new Error('请输入完整的 HTTPS API 地址，不包含账号、查询参数或片段。');
  }
  return url.href.replace(/\/+$/, '');
}

export function parseConfig(text) {
  return getStaticTOMLValue(parseForESLint(text).ast);
}

function sharedAuthProviders(config) {
  return Object.entries(config.model_providers || {}).filter(([id, p]) => id !== 'codex_api_manager'
    && p.requires_openai_auth === true && p.wire_api === 'responses' && p.base_url
    && !p.env_key && !p.experimental_bearer_token
    && !Object.keys({ ...p.http_headers, ...p.env_http_headers }).some(k => k.toLowerCase() === 'authorization'));
}

export function updateConfig(text, profile, { syncLegacy = true } = {}) {
  const ast = parseForESLint(text).ast;
  const top = ast.body[0];
  const edits = [];
  const additions = [];
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  // Old conversations retain provider IDs. Shared auth requires their URLs to move together.
  if (syncLegacy) {
    for (const [id] of sharedAuthProviders(getStaticTOMLValue(ast))) {
      const table = top.body.find(n => n.type === 'TOMLTable' && n.resolvedKey.join('.') === `model_providers.${id}`);
      const base = table?.body.find(n => n.type === 'TOMLKeyValue' && getStaticTOMLValue(n.key).join('.') === 'base_url');
      if (!base) throw new Error('旧对话服务商地址格式不支持自动同步，请检查 Codex 配置。');
      edits.push({ start: base.value.range[0], end: base.value.range[1], text: JSON.stringify(profile.url) });
    }
  }
  const fields = { model_provider: 'codex_api_manager', model: profile.model,
    model_reasoning_effort: profile.effort };
  for (const [key, value] of Object.entries(fields)) {
    const item = top.body.find(n => n.type === 'TOMLKeyValue' && getStaticTOMLValue(n.key).join('.') === key);
    if (item) edits.push({ start: item.value.range[0], end: item.value.range[1], text: JSON.stringify(value) });
    else additions.push(`${key} = ${JSON.stringify(value)}`);
  }
  // AST ranges preserve comments, project settings, plugins, and formatting elsewhere.
  const table = top.body.find(n => n.type === 'TOMLTable' && n.resolvedKey.join('.') === 'model_providers.codex_api_manager');
  if (table) edits.push({ start: table.range[0], end: table.range[1], text: providerTable(profile, newline) });
  else edits.push({ start: text.length, end: text.length, text: newline + newline + providerTable(profile, newline) + newline });
  for (const edit of edits.sort((a, b) => b.start - a.start)) text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
  text = (additions.length ? additions.join(newline) + newline : '') + text;
  const parsed = parseConfig(text);
  if (parsed.model_providers.codex_api_manager.base_url !== profile.url) throw new Error('配置校验失败。');
  return text;
}

// Switch the global ID while keeping the active endpoint and shared authentication.
// Independent credentials or headers must never be silently repurposed.
export function updateGlobalProvider(text, id) {
  if (typeof id !== 'string' || !/^[\w.-]{1,100}$/.test(id) || ['openai', 'ollama', 'lmstudio'].includes(id.toLowerCase())) throw new Error('请选择已配置的自定义连接入口。');
  const ast = parseForESLint(text).ast, root = ast.body[0], config = getStaticTOMLValue(ast);
  const current = config.model_providers?.[config.model_provider], target = config.model_providers?.[id];
  const safe = p => p && p.wire_api === 'responses' && p.requires_openai_auth === true && typeof p.base_url === 'string' && !p.env_key && !p.experimental_bearer_token && !Object.keys({ ...p.http_headers, ...p.env_http_headers }).some(k => k.toLowerCase() === 'authorization');
  if (!safe(current) || (target && !safe(target))) throw new Error('该入口不是共享 Key 的自定义连接，无法安全切换。');
  normalizeUrl(current.base_url);
  const field = (body, name) => body.find(n => n.type === 'TOMLKeyValue' && getStaticTOMLValue(n.key).join('.') === name);
  const selected = field(root.body, 'model_provider');
  const table = root.body.find(n => n.type === 'TOMLTable' && n.resolvedKey.join('.') === `model_providers.${id}`);
  const base = table && field(table.body, 'base_url');
  if (!selected || (target && !base)) throw new Error('连接入口配置格式不支持自动修改。');
  const edits = [{ start: selected.value.range[0], end: selected.value.range[1], text: JSON.stringify(id) }];
  if (target) edits.push({ start: base.value.range[0], end: base.value.range[1], text: JSON.stringify(current.base_url) });
  else {
    const nl = text.includes('\r\n') ? '\r\n' : '\n';
    edits.push({ start: text.length, end: text.length, text: nl + nl + `[model_providers.${JSON.stringify(id)}]` + nl + `name = ${JSON.stringify(id)}` + nl + `base_url = ${JSON.stringify(current.base_url)}` + nl + 'wire_api = "responses"' + nl + 'requires_openai_auth = true' + nl });
  }
  for (const edit of edits.sort((a, b) => b.start - a.start)) text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
  const result = parseConfig(text);
  if (result.model_provider !== id || result.model_providers[id].base_url !== current.base_url) throw new Error('连接入口校验失败。');
  return text;
}

function providerTable(p, nl) {
  return ['[model_providers.codex_api_manager]', `name = ${JSON.stringify(p.name)}`,
    `base_url = ${JSON.stringify(p.url)}`, 'wire_api = "responses"', 'requires_openai_auth = true'].join(nl);
}

export function restoreMonitorConfig(text, original, expected) {
  if (text === expected) return original;
  const currentAst = parseForESLint(text || '').ast.body[0];
  const originalAst = parseForESLint(original || '').ast.body[0];
  const current = parseConfig(text || ''), before = parseConfig(original || ''), managed = parseConfig(expected);
  const provider = managed.model_provider;
  const edits = [];
  const field = (body, key) => body.find(n => n.type === 'TOMLKeyValue' && getStaticTOMLValue(n.key).join('.') === key);
  // Recover legacy aliases independently, even if another program changed the default provider.
  for (const [id, expectedProvider] of sharedAuthProviders(managed)) {
    const originalUrl = before.model_providers?.[id]?.base_url;
    if (!originalUrl || originalUrl === expectedProvider.base_url
      || current.model_providers?.[id]?.base_url !== expectedProvider.base_url) continue;
    const table = currentAst.body.find(n => n.type === 'TOMLTable' && n.resolvedKey.join('.') === `model_providers.${id}`);
    const base = table && field(table.body, 'base_url');
    if (base) edits.push({ start: base.value.range[0], end: base.value.range[1], text: JSON.stringify(originalUrl) });
  }
  const ownsDefault = current.model_provider === provider
    && current.model_providers?.[provider]?.base_url === managed.model_providers?.[provider]?.base_url;
  for (const key of ['model_provider', 'model', 'model_reasoning_effort']) {
    if (!ownsDefault) continue;
    if (!isDeepStrictEqual(current[key], managed[key])) continue;
    const item = field(currentAst.body, key), prior = field(originalAst.body, key);
    if (!item) continue;
    edits.push(prior ? { start: item.value.range[0], end: item.value.range[1], text: original.slice(...prior.value.range) }
      : { start: item.range[0], end: item.range[1], text: '' });
  }
  const tableKey = `model_providers.${provider}`;
  const table = currentAst.body.find(n => n.type === 'TOMLTable' && n.resolvedKey.join('.') === tableKey);
  const prior = originalAst.body.find(n => n.type === 'TOMLTable' && n.resolvedKey.join('.') === tableKey);
  if (ownsDefault && table && isDeepStrictEqual(current.model_providers[provider], managed.model_providers[provider])) {
    edits.push({ start: table.range[0], end: table.range[1], text: prior ? original.slice(...prior.range) : '' });
  } else if (ownsDefault && table) {
    const base = field(table.body, 'base_url');
    if (base) edits.push(prior && before.model_providers?.[provider]?.base_url
      ? { start: base.value.range[0], end: base.value.range[1], text: JSON.stringify(before.model_providers[provider].base_url) }
      : { start: base.range[0], end: base.range[1], text: '' });
  }
  for (const edit of edits.sort((a, b) => b.start - a.start)) text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
  parseConfig(text);
  return text;
}

export function dpapi(action, input) {
  if (process.platform !== 'win32') throw new Error('此版本的密钥保护需要 Windows。');
  if (action !== 'encrypt') throw new Error('Invalid encryption operation');
  const script = "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; Add-Type -AssemblyName System.Security; $v = [Console]::In.ReadToEnd(); $b = [Convert]::FromBase64String($v); $r = [Security.Cryptography.ProtectedData]::Protect($b, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($r))";
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true });
    let stdout = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.resume();
    child.on('error', () => reject(new Error('无法启动 Windows 密钥保护。')));
    child.on('close', code => code ? reject(new Error('Windows 密钥保护失败。')) : resolve(stdout.trim()));
    child.stdin.on('error', () => {});
    child.stdin.end(Buffer.from(input, 'utf8').toString('base64'));
  });
}

// Encryption accepts UTF-8; decryption accepts the ciphertext bytes, without re-encoding.
export function windowsCodec() {
  return { encrypt: value => dpapi('encrypt', value), decrypt: value => decryptDpapi(value) };
}

function decryptDpapi(input) {
  const script = "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; Add-Type -AssemblyName System.Security; $b = [Convert]::FromBase64String([Console]::In.ReadToEnd()); $r = [Security.Cryptography.ProtectedData]::Unprotect($b, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($r))";
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true });
    let stdout = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.resume();
    child.on('error', () => reject(new Error('无法解密本机密钥。')));
    child.on('close', code => code ? reject(new Error('无法解密密钥；请使用保存密钥时的 Windows 账号。')) : resolve(Buffer.from(stdout.trim(), 'base64').toString('utf8')));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

export async function atomicWrite(file, text) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try { await fs.writeFile(temporary, text, { mode: 0o600 }); await fs.rename(temporary, file); }
  finally { await fs.rm(temporary, { force: true }); }
}

const hash = value => crypto.createHash('sha256').update(value ?? '<absent>').digest('hex');
async function readOptional(file) {
  try { return await fs.readFile(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export class Manager {
  constructor({ codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
    dataDir = path.join(process.env.LOCALAPPDATA || os.homedir(), 'CodexApiManager'), codec = windowsCodec(),
    origin = hash(`${os.hostname()}|${os.userInfo().username}|${path.resolve(codexHome)}`) } = {}) {
    this.home = codexHome;
    this.dataDir = dataDir;
    this.codec = codec;
    this.origin = origin;
    this.storePath = path.join(dataDir, 'profiles.json');
    this.configPath = path.join(codexHome, 'config.toml');
    this.authPath = path.join(codexHome, 'auth.json');
    this.tail = Promise.resolve();
    this.connectionTests = new Map();
    this.deletedProfiles = new Map();
  }
  exclusive(fn) {
    const next = this.tail.then(fn);
    this.tail = next.catch(() => {});
    return next;
  }
  async init() {
    const saved = await readOptional(this.storePath);
    this.store = saved ? JSON.parse(saved) : { profiles: [], lastBackup: null };
    if (!saved) await this.persist();
  }
  async persist() { await atomicWrite(this.storePath, JSON.stringify(this.store, null, 2)); }
  async current() {
    const text = await readOptional(this.configPath) || '';
    const config = parseConfig(text);
    let auth = {};
    const raw = await readOptional(this.authPath);
    if (raw) auth = JSON.parse(raw);
    const provider = config.model_providers?.[config.model_provider] || {};
    return { text, config, url: provider.base_url, key: auth.OPENAI_API_KEY || '', model: config.model, effort: config.model_reasoning_effort };
  }
  async importCurrent() {
    const current = await this.current();
    if (!current.url || !current.key) return false;
    const url = normalizeUrl(current.url);
    let existing;
    for (const p of this.store.profiles) {
      if (normalizeUrl(p.url) === url && p.encryptedKey && await this.codec.decrypt(p.encryptedKey) === current.key) {
        existing = p;
        break;
      }
    }
    const hostname = new URL(url).hostname;
    let name = hostname;
    for (let suffix = 2; this.store.profiles.some(p => normalizeUrl(p.url) === url && p.name === name); suffix++) {
      name = `${hostname} (${suffix})`;
    }
    const p = { ...(existing || { id: crypto.randomUUID(), name, url, adapter: 'auto' }),
      model: current.model || 'gpt-6-sol', effort: current.effort || 'xhigh', encryptedKey: await this.codec.encrypt(current.key) };
    const previous = this.store;
    this.store = { ...previous, profiles: existing ? previous.profiles.map(item => item === existing ? p : item) : [...previous.profiles, p] };
    try { await this.persist(); }
    catch (error) { this.store = previous; throw error; }
    this.connectionTests.delete(p.id);
    return true;
  }
  async state() {
    const current = await this.current();
    const profiles = [];
    let currentUrl;
    try { currentUrl = normalizeUrl(current.url); } catch {}
    const candidates = [];
    for (const p of this.store.profiles) {
      const { encryptedKey, ...safe } = p;
      let profileUrl;
      try { profileUrl = normalizeUrl(p.url); } catch {}
      if (currentUrl && currentUrl === profileUrl && encryptedKey && current.key && current.key === await this.codec.decrypt(encryptedKey)) candidates.push(p);
      profiles.push({ ...safe, hasKey: !!encryptedKey, active: false, connectionTest: this.connectionTests.get(p.id) });
    }
    const active = candidates.find(p => current.model === p.model && current.effort === p.effort) || candidates[0];
    for (const p of profiles) p.active = p.id === active?.id;
    const needsProfileSync = !!active && (current.model !== active.model || current.effort !== active.effort);
    const needsProviderSync = !!active && current.config.model_provider !== 'codex_api_manager';
    const conflicts = ['OPENAI_API_KEY', 'OPENAI_BASE_URL'].filter(k => !!process.env[k]);
    const needsLegacySync = sharedAuthProviders(current.config).some(([, p]) => p.base_url !== current.url);
    const connectionRevision = hash(JSON.stringify({ provider: current.config.model_provider, providers: current.config.model_providers,
      url: current.url, key: current.key, model: current.model, effort: current.effort }));
    return { profiles, current: { url: current.url, model: current.model, provider: current.config.model_provider || '', needsLegacySync, needsProfileSync, needsProviderSync, connectionRevision }, configDir: this.home, dataDir: this.dataDir,
      canRestore: !!this.store.lastBackup && (!this.store.lastBackup.origin || this.store.lastBackup.origin === this.origin), conflicts };
  }
  async readKey(id) {
    const p = this.store.profiles.find(p => p.id === id);
    if (!p) throw new Error('API 不存在。');
    return p.encryptedKey ? this.codec.decrypt(p.encryptedKey) : '';
  }
  async listModels(input, fetcher) {
    const url = normalizeUrl(input.url);
    let key = typeof input.key === 'string' ? input.key.trim() : '';
    if (!key && input.id) {
      const p = this.store.profiles.find(p => p.id === input.id);
      if (!p || normalizeUrl(p.url) !== url) throw new Error('修改地址时请重新填写 Key，避免发送原密钥。');
      key = await this.readKey(input.id);
    }
    const { queryModels } = await import('./models.mjs');
    return queryModels(url, key, fetcher);
  }
  async save(input) {
    const name = String(input.name || '').trim();
    const model = String(input.model || '').trim();
    if (!name || name.length > 80 || !model || model.length > 100) throw new Error('名称和模型不能为空，且不能过长。');
    const url = normalizeUrl(input.url);
    if (!['auto', 'newapi', 'sub2api', 'none'].includes(input.adapter)) throw new Error('查询类型无效。');
    if (!['minimal', 'low', 'medium', 'high', 'xhigh'].includes(input.effort)) throw new Error('推理档位无效。');
    const existing = this.store.profiles.find(p => p.id === input.id);
    const key = typeof input.key === 'string' ? input.key.trim() : '';
    if (key && (key.length > 8192 || /[\r\n]/.test(key))) throw new Error('API Key 格式无效。');
    if (existing?.url !== url && existing?.encryptedKey && !key) throw new Error('修改地址时请重新填写 Key，避免把原密钥发送到另一家服务商。');
    const p = { id: existing?.id || crypto.randomUUID(), name, url, model, effort: input.effort, adapter: input.adapter,
      encryptedKey: key ? await this.codec.encrypt(key) : existing?.encryptedKey || '', favorite: existing?.favorite === true };
    const previous = this.store;
    this.store = { ...previous, profiles: existing ? previous.profiles.map(item => item === existing ? p : item) : [...previous.profiles, p] };
    try { await this.persist(); }
    catch (error) { this.store = previous; throw error; }
    this.connectionTests.delete(p.id);
  }
  async remove(id) {
    const state = await this.state();
    if (state.profiles.find(p => p.id === id)?.active) throw new Error('请先切换到其他 API，再删除当前 API。');
    const previous = this.store;
    const index = previous.profiles.findIndex(p => p.id === id);
    if (index < 0) throw new Error('API 不存在。');
    this.store = { ...previous, profiles: previous.profiles.filter(p => p.id !== id) };
    try { await this.persist(); }
    catch (error) { this.store = previous; throw error; }
    this.connectionTests.delete(id);
    const undoToken = crypto.randomUUID(), expiresAt = Date.now() + 30000;
    this.deletedProfiles.set(undoToken, { profile: previous.profiles[index], index, expiresAt });
    setTimeout(() => this.deletedProfiles.delete(undoToken), 30000).unref();
    return { undoToken, expiresAt };
  }
  async undoRemove(token) {
    const deleted = this.deletedProfiles.get(token);
    if (!deleted || deleted.expiresAt <= Date.now()) throw new Error('撤销已过期。');
    if (this.store.profiles.some(p => p.id === deleted.profile.id)) throw new Error('此 API 已存在。');
    const previous = this.store, profiles = [...previous.profiles];
    profiles.splice(Math.min(deleted.index, profiles.length), 0, deleted.profile);
    this.store = { ...previous, profiles };
    try { await this.persist(); } catch (error) { this.store = previous; throw error; }
    this.deletedProfiles.delete(token);
  }
  async setFavorite(id, favorite) {
    if (typeof favorite !== 'boolean') throw new Error('收藏设置无效。');
    const p = this.store.profiles.find(p => p.id === id);
    if (!p) throw new Error('API 不存在。');
    const previous = this.store;
    this.store = { ...previous, profiles: previous.profiles.map(item => item === p ? { ...p, favorite } : item) };
    try { await this.persist(); } catch (error) { this.store = previous; throw error; }
  }
  async switchTo(id) {
    const p = this.store.profiles.find(p => p.id === id);
    if (!p?.encryptedKey) throw new Error('请先填写此 API 的 Key。');
    const config = await readOptional(this.configPath);
    const auth = await readOptional(this.authPath);
    const nextConfig = updateConfig(config || '', p);
    const nextAuth = JSON.stringify({ OPENAI_API_KEY: await this.codec.decrypt(p.encryptedKey) }, null, 2) + '\n';
    const backupName = `backup-${Date.now()}-${crypto.randomUUID()}.json`;
    await atomicWrite(path.join(this.dataDir, 'backups', backupName), await this.codec.encrypt(JSON.stringify({ config, auth })));
    if (await readOptional(this.configPath) !== config || await readOptional(this.authPath) !== auth) {
      throw new Error('备份期间 Codex 配置发生变化，请重试切换。');
    }
    const previousBackup = this.store.lastBackup;
    try {
      await atomicWrite(this.authPath, nextAuth);
      await atomicWrite(this.configPath, nextConfig);
      this.store.lastBackup = { file: backupName, configHash: hash(nextConfig), authHash: hash(nextAuth), origin: this.origin };
      await this.persist();
    } catch (error) {
      this.store.lastBackup = previousBackup;
      try { await this.writePair(config, auth); }
      catch { throw new Error('切换未完成，自动恢复失败。请使用数据目录中的加密备份恢复配置。'); }
      throw error;
    }
  }
  async globalProviderOptions() {
    const current = await this.current();
    return { current: current.config.model_provider || '', options: sharedAuthProviders(current.config).map(([id]) => id).concat(current.config.model_providers?.codex_api_manager ? ['codex_api_manager'] : []).filter((id, i, all) => all.indexOf(id) === i && /^[\w.-]{1,100}$/.test(id) && !['openai', 'ollama', 'lmstudio'].includes(id.toLowerCase())).sort(), revision: hash(current.text) };
  }
  async setGlobalProvider(id, revision) {
    const config = await readOptional(this.configPath), auth = await readOptional(this.authPath);
    if (!config || !auth || typeof revision !== 'string' || hash(config) !== revision) throw new Error('Codex 配置已改变，请刷新后重试。');
    let authValue; try { authValue = JSON.parse(auth); } catch { throw new Error('Codex 认证配置无法读取。'); }
    if (typeof authValue.OPENAI_API_KEY !== 'string' || !authValue.OPENAI_API_KEY) throw new Error('请先切换到已保存 Key 的 API。');
    const nextConfig = updateGlobalProvider(config, id);
    if (parseConfig(config).model_provider === id || nextConfig === config) return;
    const backupName = `backup-${Date.now()}-${crypto.randomUUID()}.json`;
    await atomicWrite(path.join(this.dataDir, 'backups', backupName), await this.codec.encrypt(JSON.stringify({ config, auth })));
    if (await readOptional(this.configPath) !== config || await readOptional(this.authPath) !== auth) throw new Error('备份期间 Codex 配置发生变化，请刷新后重试。');
    const previousBackup = this.store.lastBackup;
    try {
      await atomicWrite(this.configPath, nextConfig);
      this.store.lastBackup = { file: backupName, configHash: hash(nextConfig), authHash: hash(auth), origin: this.origin };
      await this.persist();
    } catch (error) {
      this.store.lastBackup = previousBackup;
      if (await readOptional(this.configPath) === nextConfig) await atomicWrite(this.configPath, config);
      throw error;
    }
  }
  async writePair(config, auth) {
    for (const [file, content] of [[this.configPath, config], [this.authPath, auth]]) {
      if (content === null) await fs.rm(file, { force: true }); else await atomicWrite(file, content);
    }
  }
  async restore() {
    const b = this.store.lastBackup;
    if (!b) throw new Error('没有可恢复的备份。');
    if (b.origin && b.origin !== this.origin) throw new Error('这份切换备份来自另一台电脑或账号，不能覆盖本机 Codex 配置。请在本机切换后使用本机备份。');
    const config = await readOptional(this.configPath), auth = await readOptional(this.authPath);
    if (hash(config) !== b.configHash || hash(auth) !== b.authHash) throw new Error('配置已被其他程序修改，已停止恢复以保护这些改动。');
    const raw = await fs.readFile(path.join(this.dataDir, 'backups', b.file), 'utf8');
    const snapshot = JSON.parse(await this.codec.decrypt(raw));
    try { await this.writePair(snapshot.config, snapshot.auth); this.store.lastBackup = null; await this.persist(); }
    catch (error) { this.store.lastBackup = b; await this.writePair(config, auth); throw error; }
  }
  async refresh(id, fetcher) {
    const p = this.store.profiles.find(p => p.id === id);
    if (!p?.encryptedKey) throw new Error('请先填写此 API 的 Key。');
    if (this.backgroundUsage?.id === id) this.backgroundUsage.controller.abort();
    const result = await queryUsage(p, await this.codec.decrypt(p.encryptedKey), fetcher);
    await this.saveUsage(p, result);
    return result;
  }
  async refreshInBackground(profile, fetcher, signal) {
    if (signal.aborted || this.backgroundUsage || !this.store.profiles.includes(profile)) return false;
    const task = { id: profile.id, controller: new AbortController() };
    this.backgroundUsage = task;
    const combined = AbortSignal.any([signal, task.controller.signal]);
    try {
      const key = await this.codec.decrypt(profile.encryptedKey);
      const result = await queryUsage(profile, key, (url, options) => {
        combined.throwIfAborted();
        return fetcher(url, { ...options, signal: AbortSignal.any([options.signal, combined]) });
      });
      return await this.exclusive(async () => {
        if (combined.aborted || !this.store.profiles.includes(profile)) return false;
        if (result.status !== 'ok' && profile.usage?.status === 'ok') return false;
        await this.saveUsage(profile, result);
        return true;
      });
    } finally {
      this.backgroundUsage = null;
    }
  }
  async saveUsage(p, result) {
    const previous = this.store;
    this.store = { ...previous, profiles: previous.profiles.map(item => item === p ? { ...p, usage: result } : item) };
    try { await this.persist(); }
    catch (error) { this.store = previous; throw error; }
  }
  async testConnection(id, fetcher) {
    const p = this.store.profiles.find(p => p.id === id);
    if (!p?.encryptedKey) throw new Error('请先填写此 API 的 Key。');
    const { testConnection } = await import('./support.mjs');
    const result = await testConnection(p, await this.codec.decrypt(p.encryptedKey), fetcher);
    this.connectionTests.set(id, result);
    return result;
  }
}

export function normalizeUsage(adapter, raw) {
  if (!raw || typeof raw !== 'object') throw new Error('服务商返回了无法识别的用量格式。');
  const d = raw.data ?? raw;
  if (raw.success === false || d.isValid === false) throw new Error('服务商拒绝了用量查询。');
  if (adapter === 'newapi') {
    if (!Number.isFinite(d.total_available) || !Number.isFinite(d.total_used)) throw new Error('服务商返回了无法识别的用量格式。');
    return { remaining: d.unlimited_quota ? null : d.total_available, used: d.total_used, unit: '额度',
      unlimited: !!d.unlimited_quota, scope: '此 Key 额度', expiresAt: d.expires_at > 0 ? d.expires_at * 1000 : null };
  }
  const numeric = value => {
    if (typeof value === 'string' && value.length <= 64 && /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value)) value = Number(value);
    return Number.isFinite(value) ? value : null;
  };
  if (numeric(d.remaining) === null && !d.usage && !d.subscription && !d.rate_limits) throw new Error('服务商返回了无法识别的用量格式。');
  const units = ['USD', 'CNY', 'EUR', 'GBP', 'JPY', 'CAD', 'AUD', 'HKD', 'TWD', 'SGD', 'KRW', '额度'];
  const windows = new Set(['daily', 'weekly', 'monthly', '5h', '1d', '7d']);
  return { remaining: numeric(d.remaining), used: numeric(d.quota?.used ?? d.usage?.total?.actual_cost),
    today: numeric(d.usage?.today?.actual_cost), tokens: numeric(d.usage?.today?.total_tokens), unit: !d.unit ? 'USD' : units.includes(d.unit) ? d.unit : '额度',
    scope: d.quota ? '此 Key 额度' : d.subscription ? '套餐剩余额度' : d.balance !== undefined ? '账户余额' : '服务商用量',
    windows: (Array.isArray(d.rate_limits) ? d.rate_limits.slice(0, 50) : []).filter(w => w && typeof w === 'object').map(w => ({ name: windows.has(w.window) ? w.window : '额度窗口', used: numeric(w.used), limit: numeric(w.limit) })),
    subscription: d.subscription ? ['daily', 'weekly', 'monthly'].filter(w => numeric(d.subscription[`${w}_limit_usd`]) !== null).map(w => ({ name: w, used: numeric(d.subscription[`${w}_usage_usd`]), limit: numeric(d.subscription[`${w}_limit_usd`]) })) : [] };
}

async function readUsageBody(response) {
  if (!response.body?.getReader) {
    const text = await response.text();
    if (Buffer.byteLength(text) > 1_000_000) throw new Error('用量响应过大');
    return text;
  }
  const reader = response.body.getReader();
  const chunks = []; let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 1_000_000) throw new Error('用量响应过大');
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export async function queryUsage(profile, key, fetcher = fetch) {
  const checkedAt = new Date().toISOString();
  if (profile.adapter === 'none') return { status: 'unsupported', message: '未配置用量查询', checkedAt };
  const adapters = profile.adapter === 'auto' ? ['sub2api', 'newapi'] : [profile.adapter];
  let lastError;
  for (const adapter of adapters) {
      const root = profile.url.replace(/\/v1\/?$/, '');
      const endpoint = adapter === 'newapi' ? root + '/api/usage/token' : profile.url + (profile.auth ? '/v1/usage' : '/usage');
    try {
      const options = { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10000), redirect: 'manual' };
      let response = await fetcher(endpoint, options);
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers?.get('location');
        const target = location && new URL(location, endpoint);
        // Only the exact same-origin trailing-slash variant may receive this key.
        if (!target || target.href !== endpoint + '/') throw new Error('服务商用量接口发生不兼容的跳转');
        await response.body?.cancel();
        response = await fetcher(target.href, { ...options, redirect: 'error' });
      }
      if (!response.ok) await response.body?.cancel();
      if (response.status === 404 || response.status === 405) { lastError = '该站点不支持此用量接口'; continue; }
      if (response.status === 401 || response.status === 403) throw new Error('Key 无效，或没有用量查询权限');
      if (!response.ok) throw new Error(`查询失败（HTTP ${response.status}）`);
      const body = await readUsageBody(response);
      let raw;
      try { raw = JSON.parse(body); } catch { lastError = '该站点未返回用量数据'; continue; }
      return { ...normalizeUsage(adapter, raw), status: 'ok', checkedAt };
    } catch (e) {
      // Only fixed messages reach unencrypted snapshots, never transport errors or upstream strings.
      const known = new Set(['服务商用量接口发生不兼容的跳转', 'Key 无效，或没有用量查询权限', '用量响应过大',
        '服务商拒绝了用量查询。', '服务商返回了无法识别的用量格式。']);
      lastError = e.name === 'TimeoutError' || e.name === 'AbortError' ? '连接超时'
        : e.cause?.message === 'unexpected redirect' ? '服务商用量接口发生不兼容的跳转'
        : known.has(e.message) || /^查询失败（HTTP [1-5]\d\d）$/.test(e.message) ? e.message
        : '连接失败，请检查地址、网络和 HTTPS 证书';
      break;
    }
  }
  return { status: 'error', message: lastError || '暂时无法查询', checkedAt };
}
