import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Manager, atomicWrite, normalizeUrl } from './core.mjs';

const DEFAULT_URL = 'https://api.deepseek.com';
const read = file => fs.readFile(file, 'utf8').catch(e => { if (e.code === 'ENOENT') return null; throw e; });
const digest = text => crypto.createHash('sha256').update(text).digest('hex');
const value = x => typeof x === 'string' ? x.trim() : '';

export function normalizeDeepSeekUrl(input) {
  if (typeof input !== 'string' || input.length > 2000) throw new Error('请输入有效的 HTTPS 地址。');
  let url;
  try { url = normalizeUrl(input.trim()); } catch { throw new Error('请输入有效的 HTTPS 地址。'); }
  return url.replace(/\/v1$/, '');
}

export function deepseekProfile(input) {
  const { name, url, model, key } = input;
  const adapter = input.adapter ?? 'none';
  if (!['auto', 'newapi', 'sub2api', 'none'].includes(adapter)) throw new Error('查询类型无效。');
  const result = { name: value(name), url: normalizeDeepSeekUrl(url || DEFAULT_URL), model: value(model), key: value(key), adapter };
  if (!result.name || result.name.length > 80 || !result.model || result.model.length > 100 || /[\r\n\0]/.test(result.model)) throw new Error('请输入有效的名称和模型 ID。');
  if (result.key.length > 8192 || /[^\x21-\x7e]/.test(result.key)) throw new Error('Key 格式无效。');
  return result;
}

function parseConfig(raw) {
  let config;
  try { config = raw === null ? {} : JSON.parse(raw.replace(/^\uFEFF/, '')); }
  catch { throw new Error('DeepSeek 的 config.json 不是有效的 JSON。'); }
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('DeepSeek 的 config.json 格式无效。');
  return config;
}

export class DeepSeekManager extends Manager {
  constructor({ deepseekHome = process.env.DEEPSEEK_CONFIG_DIR || path.join(os.homedir(), '.deepseek'), ...options }) {
    super({ ...options, codexHome: path.resolve(deepseekHome) });
    this.storePath = path.join(this.dataDir, 'deepseek-profiles.json');
    this.configPath = path.join(this.home, 'config.json');
  }
  async state() {
    const raw = await read(this.configPath);
    let config = {}, configError = '';
    try { config = parseConfig(raw); } catch (e) { configError = e.message; }
    const url = value(config.base_url), key = value(config.api_key), model = value(config.model);
    const profiles = [];
    for (const { encryptedKey, ...p } of this.store.profiles) {
      const active = !!(url === p.url && key && encryptedKey && await this.codec.decrypt(encryptedKey) === key && model === p.model);
      profiles.push({ ...p, adapter: p.adapter ?? 'none', active: active && !profiles.some(row => row.active), hasKey: !!encryptedKey, connectionTest: this.connectionTests.get(p.id) });
    }
    const backup = this.store.lastBackup;
    return { profiles, current: { url, model }, configError, configDir: this.home, dataDir: this.dataDir,
      canRestore: !!backup && backup.origin === this.origin && raw !== null && backup.hash === digest(raw) };
  }
  async save(input) {
    const existing = this.store.profiles.find(p => p.id === input.id);
    if (input.id && !existing) throw new Error('API 不存在。');
    const { key, ...profile } = deepseekProfile(input);
    if (!key && (!existing?.encryptedKey || profile.url !== existing.url)) throw new Error('请填写此 API 的 Key；修改地址时需要重新填写。');
    const next = { ...profile, id: existing?.id || crypto.randomUUID(), favorite: existing?.favorite === true,
      encryptedKey: key ? await this.codec.encrypt(key) : existing.encryptedKey };
    const previous = this.store;
    this.store = { ...previous, profiles: existing ? previous.profiles.map(p => p === existing ? next : p) : [...previous.profiles, next] };
    try { await this.persist(); } catch (e) { this.store = previous; throw e; }
    this.connectionTests.delete(next.id);
  }
  async listModels(input, fetcher) {
    const url = normalizeDeepSeekUrl(input.url || DEFAULT_URL);
    let key = value(input.key);
    if (!key && input.id) {
      const p = this.store.profiles.find(row => row.id === input.id);
      if (p?.url !== url) throw new Error('修改地址后请填写该服务商的 Key。');
      key = await this.readKey(input.id);
    }
    const { queryModels } = await import('./models.mjs');
    return queryModels(url, key, fetcher);
  }
  async importCurrent() {
    const raw = await read(this.configPath);
    if (raw === null) return false;
    let config;
    try { config = parseConfig(raw); } catch { return false; }
    if (!config.base_url || !config.api_key) return false;
    const url = normalizeDeepSeekUrl(config.base_url), key = value(config.api_key), model = value(config.model);
    let existing;
    for (const p of this.store.profiles) {
      if (p.url === url && await this.readKey(p.id) === key) { existing = p; break; }
    }
    const host = new URL(url).hostname;
    let name = host;
    for (let n = 2; this.store.profiles.some(p => p.url === url && p.name === name); n++) name = host + ' (' + n + ')';
    await this.save({ id: existing?.id, name: existing?.name || name, url, key, model });
    return true;
  }
  async switchTo(id) {
    const profile = this.store.profiles.find(p => p.id === id);
    if (!profile?.encryptedKey) throw new Error('请选择已保存 Key 的 DeepSeek API。');
    const { key, url, model } = deepseekProfile({ ...profile, key: await this.codec.decrypt(profile.encryptedKey) });
    if (!key) throw new Error('此 API 缺少 Key。');
    const raw = await read(this.configPath);
    const next = JSON.stringify({ base_url: url, api_key: key, model }, null, 2) + '\n';
    if (raw === next) return;
    const file = `deepseek-${crypto.randomUUID()}.enc`;
    await atomicWrite(path.join(this.dataDir, 'backups', file), await this.codec.encrypt(JSON.stringify({ raw })));
    await this.commit(raw, next, { file, hash: digest(next), origin: this.origin });
  }
  async restore() {
    const backup = this.store.lastBackup;
    if (!backup || backup.origin !== this.origin) throw new Error('没有可在本机撤销的 DeepSeek 切换。');
    const current = await read(this.configPath);
    if (current === null || digest(current) !== backup.hash) throw new Error('DeepSeek 配置已被其他程序修改，无法撤销。');
    const { raw } = JSON.parse(await this.codec.decrypt(await fs.readFile(path.join(this.dataDir, 'backups', backup.file), 'utf8')));
    await this.commit(current, raw, null);
  }
  async commit(before, after, backup) {
    const write = text => text === null ? fs.rm(this.configPath, { force: true }) : atomicWrite(this.configPath, text);
    if (await read(this.configPath) !== before) throw new Error('DeepSeek 配置已变化，请重试。');
    await write(after);
    const previous = this.store;
    this.store = { ...previous, lastBackup: backup };
    try { await this.persist(); }
    catch (e) { this.store = previous; if (await read(this.configPath) === after) await write(before); throw e; }
  }
}