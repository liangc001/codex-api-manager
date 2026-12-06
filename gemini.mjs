import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { atomicWrite } from './core.mjs';

const files = ['oauth_creds.json', 'google_accounts.json', 'settings.json'];
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const email = value => typeof value === 'string' && value.length <= 254 && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(value) ? value.trim().toLowerCase() : '';
const json = raw => {
  try {
    const result = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!object(result)) throw new Error();
    return result;
  } catch { throw new Error('Gemini 配置不是有效的 JSON，未修改现有文件。'); }
};
const serialize = value => JSON.stringify(value, null, 2) + '\n';
const nameOf = value => {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 80 || /[\r\n\0]/.test(value)) throw new Error('请输入 1–80 字的账号名称。');
  return value.trim();
};

async function read(file, max = 512 * 1024) {
  try {
    const info = await fs.lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > max) throw new Error();
    return await fs.readFile(file, 'utf8');
  } catch (error) { if (error.code === 'ENOENT') return null; throw new Error('Gemini 文件无法读取或格式不受支持。'); }
}

function credentials(value) {
  if (!object(value) || typeof value.refresh_token !== 'string' || !value.refresh_token.trim() || value.refresh_token.length > 32768 || /[\r\n\0]/.test(value.refresh_token))
    throw new Error('未找到完整的 Google 登录，请在 Gemini CLI 中完成登录。');
  // Never accept a service account or another authentication protocol.
  if (value.type && value.type !== 'authorized_user') throw new Error('这里只支持 Google 个人登录账号。');
  const result = {};
  for (const key of ['access_token', 'refresh_token', 'scope', 'token_type', 'id_token', 'expiry_date']) {
    if (value[key] === undefined || value[key] === null) continue;
    if (key === 'expiry_date' ? !Number.isFinite(value[key]) : typeof value[key] !== 'string' || value[key].length > 65536 || /[\r\n\0]/.test(value[key]))
      throw new Error('Google 登录凭据格式不受支持。');
    result[key] = value[key];
  }
  return result;
}

function accountFrom(raw) {
  if (!raw['oauth_creds.json'] || !raw['google_accounts.json']) return null;
  const tokens = credentials(json(raw['oauth_creds.json']));
  const active = email(json(raw['google_accounts.json']).active);
  if (!active) throw new Error('Gemini 尚未保存登录邮箱，请完成官方登录后重试。');
  // id_token is only an additional local consistency check, never an OAuth verifier.
  if (tokens.id_token) {
    try {
      const claims = JSON.parse(Buffer.from(tokens.id_token.split('.')[1], 'base64url'));
      if (email(claims.email) && email(claims.email) !== active) throw new Error('identity mismatch');
    } catch { throw new Error('Google 登录与账号信息不一致，请重新登录。'); }
  }
  return { email: active, credentials: tokens };
}

export async function googleIdentity(tokens, fetcher = fetch) {
  if (typeof tokens.access_token !== 'string' || !tokens.access_token) throw new Error('当前登录需要刷新，请先在 Gemini CLI 中完成登录。');
  let response;
  try {
    response = await fetcher('https://www.googleapis.com/oauth2/v2/userinfo', { method: 'GET',
      headers: { Authorization: 'Bearer ' + tokens.access_token, Accept: 'application/json' },
      redirect: 'manual', credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(15000) });
    if (response.status === 401) throw new Error('expired');
    if (!response.ok || !response.body) throw new Error('unavailable');
    const reader = response.body.getReader(), chunks = []; let length = 0;
    try {
      while (true) {
        const { done, value } = await reader.read(); if (done) break;
        length += value.byteLength; if (length > 32768) throw new Error('unavailable');
        chunks.push(value);
      }
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    const address = email(JSON.parse(Buffer.concat(chunks).toString('utf8')).email);
    if (!address) throw new Error('unavailable');
    return address;
  } catch (error) {
    if (error.message === 'expired') throw new Error('Google 登录已过期，请先在 Gemini CLI 中重新登录或刷新。');
    throw new Error('无法向 Google 核对登录账号，请检查网络或 VPN 后重试。');
  } finally { await response?.body?.cancel().catch(() => {}); }
}

export class GeminiAccounts {
  constructor({ dataDir, codec, home = path.join(process.env.GEMINI_CLI_HOME || os.homedir(), '.gemini'), running = async () => false, environment = process.env, identify = googleIdentity }) {
    Object.assign(this, { dataDir, codec, home: path.resolve(home), running, environment, identify });
    this.file = path.join(dataDir, 'gemini-accounts.enc');
    this.journal = path.join(dataDir, 'gemini-switch-recovery.enc');
    this.tail = Promise.resolve(); this.warning = '';
    this.verified = new Map();
  }
  exclusive(action) {
    const task = this.tail.then(action, action);
    this.tail = task.catch(() => {});
    return task;
  }
  async init() {
    const raw = await read(this.file, 16 * 1024 * 1024);
    try {
      this.store = raw ? JSON.parse(await this.codec.decrypt(raw)) : { version: 1, accounts: [] };
      if (this.store.version !== 1 || !Array.isArray(this.store.accounts) || this.store.accounts.length > 500) throw new Error();
      const ids = new Set(), emails = new Set();
      for (const item of this.store.accounts) {
        if (!/^[a-f0-9-]{36}$/i.test(item.id) || ids.has(item.id) || emails.has(item.email) || !email(item.email) || nameOf(item.name) !== item.name) throw new Error();
        credentials(item.credentials); ids.add(item.id); emails.add(item.email);
      }
    } catch { throw new Error('Gemini 账号文件无法解密或已损坏，请恢复原数据和 secrets.key。'); }
    await this.recover();
  }
  async persist(next = this.store) {
    await atomicWrite(this.file, await this.codec.encrypt(serialize(next)));
    this.store = next;
  }
  async snapshot(home = this.home) {
    let directory = path.resolve(home);
    while (true) {
      const info = await fs.lstat(directory).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
      if (info && (!info.isDirectory() || info.isSymbolicLink())) throw new Error('Gemini 目录不支持符号链接或重定向，未修改。');
      const parent = path.dirname(directory);
      if (directory === parent) break;
      directory = parent;
    }
    const result = {};
    for (const name of files) result[name] = await read(path.join(home, name));
    return result;
  }
  storageConflict() {
    return Object.entries(this.environment).some(([key, value]) => key.toUpperCase() === 'GEMINI_FORCE_ENCRYPTED_FILE_STORAGE' && value === 'true');
  }
  async state() {
    let current, configError = this.warning, authType = '', conflicts = [];
    try {
      const raw = await this.snapshot();
      const settings = raw['settings.json'] ? json(raw['settings.json']) : {};
      authType = settings.security?.auth?.selectedType || '';
      if (this.storageConflict()) throw new Error('Gemini 已启用系统凭据存储，此模式暂不支持账号切换；可通过“添加账号”使用独立的官方登录。');
      current = accountFrom(raw);
    } catch (error) { configError ||= error.message; }
    for (const key of ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_GEMINI_BASE_URL', 'GEMINI_CLI_AUTH_OVERRIDE'])
      if (this.environment[key]) conflicts.push(key);
    const active = current && (!authType || authType === 'oauth-personal') ? this.store.accounts.find(a => a.email === current.email && a.credentials.refresh_token === current.credentials.refresh_token) : null;
    return { accounts: this.store.accounts.map(({ id, name, email: address, updatedAt }) => ({ id, name, email: address, updatedAt, active: id === active?.id })),
      currentEmail: current?.email || '', currentSaved: !!active, authType, configError, conflicts, configDir: this.home,
      canSaveCurrent: !!current && (!authType || authType === 'oauth-personal') && !this.storageConflict(),
      canRestore: !!this.store.lastSwitch && this.store.lastSwitch.home === this.home && !this.warning };
  }
  async saveAccount(account, name) {
    const existing = this.store.accounts.find(item => item.email === account.email);
    if (existing && (!name || name === existing.name) && JSON.stringify(existing.credentials) === JSON.stringify(account.credentials)) return existing.id;
    const next = { id: existing?.id || crypto.randomUUID(), name: name ? nameOf(name) : existing?.name || account.email,
      ...account, updatedAt: new Date().toISOString() };
    if (!existing && this.store.accounts.length >= 500) throw new Error('最多保存 500 个 Google 账号。');
    await this.persist({ ...this.store, accounts: existing ? this.store.accounts.map(item => item === existing ? next : item) : [...this.store.accounts, next] });
    return next.id;
  }
  async verifyIdentity(account) {
    const known = this.store.accounts.find(item => item.email === account.email && item.credentials.refresh_token === account.credentials.refresh_token);
    if (known) return;
    const key = crypto.createHash('sha256').update(account.credentials.access_token || '').digest('hex');
    let actual = this.verified.get(key);
    if (!actual) {
      actual = await this.identify(account.credentials);
      if (this.verified.size >= 128) this.verified.delete(this.verified.keys().next().value);
      this.verified.set(key, actual);
    }
    if (actual !== account.email) throw new Error('Google 实际账号与缓存邮箱不一致，请重新完成官方登录。');
  }
  async saveCurrent(name) {
    if (this.storageConflict()) throw new Error('当前 Gemini 使用系统凭据存储，无法读取文件登录；请使用“添加账号”。');
    const raw = await this.snapshot(), settings = raw['settings.json'] ? json(raw['settings.json']) : {};
    if (settings.security?.auth?.selectedType && settings.security.auth.selectedType !== 'oauth-personal') throw new Error('当前 Gemini 不是 Google 登录模式。');
    const account = accountFrom(raw);
    if (!account) throw new Error('未检测到 Google 登录，请先添加账号。');
    await this.verifyIdentity(account);
    const latest = await this.snapshot();
    if (files.some(name => raw[name] !== latest[name])) throw new Error('Gemini 登录正在变化，请稍后重试。');
    return this.saveAccount(account, name);
  }
  async captureLogin(home, name, expectedEmail) {
    const first = await this.snapshot(home), account = accountFrom(first);
    if (!account) return null;
    if (expectedEmail && account.email !== expectedEmail) return null;
    await this.verifyIdentity(account);
    // Credentials and the account cache are written separately by Gemini CLI.
    const second = await this.snapshot(home);
    if (files.some(file => first[file] !== second[file])) return null;
    return this.saveAccount(account, name);
  }
  async rename(id, name) {
    if (!this.store.accounts.some(item => item.id === id)) throw new Error('账号不存在。');
    await this.persist({ ...this.store, accounts: this.store.accounts.map(item => item.id === id ? { ...item, name: nameOf(name) } : item) });
  }
  async remove(id) {
    if (!this.store.accounts.some(item => item.id === id)) throw new Error('账号不存在。');
    await this.persist({ ...this.store, accounts: this.store.accounts.filter(item => item.id !== id) });
  }
  async writeSnapshot(before, after) {
    const written = [];
    try {
      for (const name of files) {
        if (before[name] === after[name]) continue;
        if (await read(path.join(this.home, name)) !== before[name]) throw new Error('Gemini 配置已被其他程序修改，请重试。');
        if (after[name] === null) await fs.rm(path.join(this.home, name), { force: true });
        else await atomicWrite(path.join(this.home, name), after[name]);
        written.push(name);
      }
    } catch (error) {
      for (const name of written.reverse()) {
        if (await read(path.join(this.home, name)) !== after[name]) continue;
        if (before[name] === null) await fs.rm(path.join(this.home, name), { force: true });
        else await atomicWrite(path.join(this.home, name), before[name]);
      }
      throw error;
    }
  }
  async recover() {
    const raw = await read(this.journal, 32 * 1024 * 1024);
    if (!raw) return;
    try {
      const task = JSON.parse(await this.codec.decrypt(raw));
      if (task.home !== this.home || !object(task.before) || !object(task.after)) throw new Error();
      if (await this.running()) throw new Error();
      const current = await this.snapshot();
      if (files.some(name => ![task.before[name], task.after[name]].includes(current[name]))) throw new Error();
      await this.writeSnapshot(current, task.before);
      if (task.storeBefore) await this.persist(task.storeBefore);
      await fs.rm(this.journal, { force: true });
      this.warning = '';
    } catch { this.warning = '上次 Gemini 切换未完成。请关闭 Gemini CLI 后重新打开管理工具；已保留恢复备份。'; }
  }
  async transaction(before, after, next) {
    if (this.warning) throw new Error(this.warning);
    if (await read(this.journal, 32 * 1024 * 1024)) throw new Error('存在未完成的 Gemini 切换，请重新打开管理工具。');
    const previous = this.store;
    await atomicWrite(this.journal, await this.codec.encrypt(serialize({ home: this.home, before, after, storeBefore: previous })));
    try {
      await this.writeSnapshot(before, after);
      await this.persist(next);
      await fs.rm(this.journal, { force: true });
    } catch (error) {
      const current = await this.snapshot();
      if (files.every(name => [before[name], after[name]].includes(current[name]))) {
        await this.writeSnapshot(current, before);
        await this.persist(previous);
        await fs.rm(this.journal, { force: true });
      }
      throw error;
    }
  }
  async assertSwitchable() {
    if (this.storageConflict()) throw new Error('Gemini 已启用系统凭据存储，无法安全替换文件登录。');
    const policyFile = this.environment.GEMINI_CLI_SYSTEM_SETTINGS_PATH || (process.platform === 'win32'
      ? 'C:\\ProgramData\\gemini-cli\\settings.json' : process.platform === 'darwin' ? '/Library/Application Support/GeminiCli/settings.json' : '/etc/gemini-cli/settings.json');
    const raw = await read(policyFile);
    if (raw) {
      const policy = json(raw).security?.auth;
      if (policy && (policy.useExternalAuth || ['enforcedType', 'selectedType'].some(key => policy[key] && policy[key] !== 'oauth-personal')))
        throw new Error('系统 Gemini 策略使用其他认证方式，未修改现有登录。');
    }
    if (await this.running()) throw new Error('请先退出已打开的 Gemini CLI，再切换账号。');
  }
  async switchTo(id) {
    await this.assertSwitchable();
    let target = this.store.accounts.find(item => item.id === id);
    if (!target) throw new Error('账号不存在。');
    const before = await this.snapshot();
    const settings = before['settings.json'] ? json(before['settings.json']) : {};
    if (settings.security !== undefined && !object(settings.security) || settings.security?.auth !== undefined && !object(settings.security.auth))
      throw new Error('Gemini 的认证设置格式无效。');
    if (settings.security?.auth?.useExternalAuth || settings.security?.auth?.enforcedType && settings.security.auth.enforcedType !== 'oauth-personal') throw new Error('Gemini 设置强制使用其他认证方式，未修改。');
    let current;
    if (before['oauth_creds.json']) current = accountFrom(before);
    if (before['oauth_creds.json'] && !current) throw new Error('现有 Gemini 登录缺少账号信息，请先在 Gemini CLI 中重新登录。');
    if (current) { await this.verifyIdentity(current); await this.saveAccount(current); }
    target = this.store.accounts.find(item => item.id === id);
    const accounts = before['google_accounts.json'] ? json(before['google_accounts.json']) : {};
    const old = new Set(Array.isArray(accounts.old) ? accounts.old.filter(item => typeof item === 'string') : []);
    if (accounts.active && accounts.active !== target.email) old.add(accounts.active);
    old.delete(target.email);
    const after = { ...before,
      'oauth_creds.json': serialize(credentials(target.credentials)),
      'google_accounts.json': serialize({ ...accounts, active: target.email, old: [...old] }),
      'settings.json': serialize({ ...settings, security: { ...settings.security, auth: { ...settings.security?.auth, selectedType: 'oauth-personal' } } }) };
    await this.assertSwitchable();
    await this.transaction(before, after, { ...this.store, lastSwitch: { home: this.home, before, after } });
  }
  async restore() {
    await this.assertSwitchable();
    const backup = this.store.lastSwitch;
    if (!backup || backup.home !== this.home) throw new Error('没有可在本机撤销的 Gemini 切换。');
    const current = await this.snapshot();
    if (files.some(name => current[name] !== backup.after[name])) throw new Error('Gemini 配置已变化，未覆盖现有登录。');
    await this.transaction(current, backup.before, { ...this.store, lastSwitch: null });
  }
}
