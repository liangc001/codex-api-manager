import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { atomicWrite } from './core.mjs';

const address = value => typeof value === 'string' && value.length <= 254 && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(value) ? value.toLowerCase() : '';
const label = value => {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 80 || /[\r\n\0]/.test(value)) throw new Error('请输入 1–80 字的账号名称。');
  return value.trim();
};
const json = value => JSON.stringify(value, null, 2);
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const object = value => value && typeof value === 'object' && !Array.isArray(value);
export const sameCredential = (left, right) => left === null || right === null ? left === right
  : ['blob', 'userName', 'comment', 'alias', 'persist', 'flags'].every(key => left?.[key] === right?.[key]);

export function agyIdentity(entry) {
  if (!entry) return null;
  try {
    if (!object(entry) || typeof entry.blob !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(entry.blob) || entry.blob.length > 7000 ||
        ![1, 2, 3].includes(entry.persist) || entry.flags !== 0 || ['userName', 'comment', 'alias'].some(key => typeof entry[key] !== 'string' || entry[key].length > 1000)) throw new Error();
    const raw = JSON.parse(Buffer.from(entry.blob, 'base64').toString('utf8'));
    // These fields are saved together by the official CLI in one native credential.
    if (raw.auth_method !== 'consumer' || !address(raw.id_token_email) || !object(raw.token) ||
        typeof raw.token.refresh_token !== 'string' || !raw.token.refresh_token || raw.token.refresh_token.length > 4096 || /[\r\n\0]/.test(raw.token.refresh_token)) throw new Error();
    return { email: address(raw.id_token_email), identity: hash(raw.token.refresh_token), authType: 'consumer' };
  } catch { throw new Error('当前 agy 凭据不是受支持的 Google 个人登录，已保留原登录。'); }
}

async function read(file) {
  try {
    const info = await fs.lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 16 * 1024 * 1024) throw new Error();
    return await fs.readFile(file, 'utf8');
  } catch (error) { if (error.code === 'ENOENT') return null; throw new Error('无法读取 agy 账号文件，请检查目录权限。'); }
}

export class AgyAccounts {
  constructor({ dataDir, codec, credentials, running = async () => false, home = path.join(os.homedir(), '.gemini/antigravity-cli') }) {
    Object.assign(this, { dataDir, codec, credentials, running, home });
    this.file = path.join(dataDir, 'agy-accounts.enc');
    this.journal = path.join(dataDir, 'agy-account-recovery.enc');
    this.tail = Promise.resolve(); this.warning = ''; this.pending = null;
  }
  exclusive(action) {
    const task = this.tail.then(action, action); this.tail = task.catch(() => {}); return task;
  }
  async init() {
    const raw = await read(this.file);
    try {
      this.store = raw ? JSON.parse(await this.codec.decrypt(raw)) : { version: 1, accounts: [] };
      if (this.store.version !== 1 || !Array.isArray(this.store.accounts) || this.store.accounts.length > 500) throw new Error();
      const ids = new Set(), addresses = new Set();
      for (const row of this.store.accounts) {
        if (!/^[a-f0-9-]{36}$/i.test(row.id) || ids.has(row.id) || addresses.has(row.email) || row.email !== agyIdentity(row.entry)?.email || label(row.name) !== row.name) throw new Error();
        ids.add(row.id); addresses.add(row.email);
      }
    } catch { throw new Error('agy 账号无法解密或已损坏，请恢复原账号文件和 secrets.key。'); }
    await this.recover();
  }
  async persist(store = this.store) {
    await atomicWrite(this.file, await this.codec.encrypt(json(store))); this.store = store;
  }
  async saveEntry(entry, name) {
    const identity = agyIdentity(entry);
    if (!identity) throw new Error('未找到 agy 登录，请先添加账号。');
    const existing = this.store.accounts.find(row => row.email === identity.email);
    if (existing && sameCredential(existing.entry, entry) && (!name || name === existing.name)) return existing.id;
    if (!existing && this.store.accounts.length >= 500) throw new Error('最多保存 500 个账号。');
    const next = { id: existing?.id || crypto.randomUUID(), email: identity.email, name: name ? label(name) : existing?.name || identity.email,
      entry, updatedAt: new Date().toISOString(),
      ...(existing?.quota?.identity === identity.identity ? { quota: existing.quota } : {}) };
    await this.persist({ ...this.store, accounts: existing ? this.store.accounts.map(row => row === existing ? next : row) : [...this.store.accounts, next] });
    return next.id;
  }
  async state() {
    let current, configError = this.warning;
    try { current = agyIdentity(this.pending?.kind === 'login' ? this.pending.before : await this.credentials.read({ cached: true })); } catch (error) { configError ||= error.message; }
    const active = current && this.store.accounts.find(row => row.email === current.email && agyIdentity(row.entry).identity === current.identity);
    return { accounts: this.store.accounts.map(({ id, name, email, updatedAt }) => ({ id, name, email, updatedAt, active: active?.id === id })),
      currentEmail: current?.email || '', currentSaved: !!active, hasCurrent: !!current, canSaveCurrent: !!current && !this.pending,
      authType: current?.authType || '', configError, conflicts: [], configDir: this.home,
      canRestore: !!this.store.lastSwitch && this.store.lastSwitch.owner === await this.owner() && !this.pending,
      recovery: !!this.pending, loginInProgress: this.pending?.kind === 'login' };
  }
  owner() { return this.credentials.owner(); }
  async assertIdle() {
    if (await this.running()) throw new Error('请先退出正在运行的 agy 或 Antigravity，再切换账号。');
  }
  async saveCurrent(name) {
    if (this.pending) throw new Error('请先完成或取消当前账号操作。');
    const entry = await this.credentials.read(); return this.saveEntry(entry, name);
  }
  async rename(id, name) {
    if (!this.store.accounts.some(row => row.id === id)) throw new Error('账号不存在。');
    await this.persist({ ...this.store, accounts: this.store.accounts.map(row => row.id === id ? { ...row, name: label(name) } : row) });
  }
  async remove(id) {
    if (!this.store.accounts.some(row => row.id === id)) throw new Error('账号不存在。');
    await this.persist({ ...this.store, accounts: this.store.accounts.filter(row => row.id !== id) });
  }
  async writeJournal(task) {
    if (!this.pending && await read(this.journal)) throw new Error('已有 agy 恢复记录，未覆盖备份，请先恢复原登录。');
    await atomicWrite(this.journal, await this.codec.encrypt(json(task))); this.pending = task;
  }
  async clearJournal() { await fs.rm(this.journal, { force: true }); this.pending = null; this.warning = ''; }
  async switchTo(id) {
    if (this.pending || this.warning) throw new Error('请先恢复或完成上次 agy 账号操作。');
    await this.assertIdle();
    let target = this.store.accounts.find(row => row.id === id);
    if (!target) throw new Error('账号不存在。');
    const before = await this.credentials.read();
    if (before) await this.saveEntry(before); // Preserve refreshes and unlisted current accounts.
    target = this.store.accounts.find(row => row.id === id);
    if (sameCredential(before, target.entry)) return;
    const task = { kind: 'switch', owner: await this.owner(), before, after: target.entry, storeBefore: this.store };
    await this.writeJournal(task);
    try {
      await this.assertIdle(); await this.credentials.replace(before, target.entry);
      await this.persist({ ...this.store, lastSwitch: { owner: task.owner, before, after: target.entry } });
      await this.clearJournal();
    } catch (error) { await this.recover(); throw error; }
  }
  async restore() {
    if (this.pending || this.warning) throw new Error('请先恢复上次账号操作。');
    const last = this.store.lastSwitch;
    if (!last || last.owner !== await this.owner()) throw new Error('没有可在本机撤销的 agy 切换。');
    await this.assertIdle();
    const current = await this.credentials.read();
    if (!sameCredential(current, last.after)) throw new Error('agy 登录已变化，未覆盖当前账号。');
    const task = { kind: 'switch', owner: await this.owner(), before: current, after: last.before, storeBefore: this.store };
    await this.writeJournal(task);
    try {
      await this.credentials.replace(current, last.before);
      await this.persist({ ...this.store, lastSwitch: null }); await this.clearJournal();
    } catch (error) { await this.recover(); throw error; }
  }
  async beginLogin(name) {
    if (this.pending || this.warning) throw new Error('已有账号操作待完成，请先恢复登录。');
    await this.assertIdle();
    const before = await this.credentials.read();
    if (before) agyIdentity(before);
    const task = { kind: 'login', owner: await this.owner(), before, observed: null, observedSet: false, name: name ? label(name) : undefined };
    // This encrypted checkpoint is durable before removing the one fixed credential.
    await this.writeJournal(task);
    await this.assertIdle();
    try { await this.credentials.replace(before, null); }
    catch (error) { await this.recover(); throw error; }
  }
  async observeLogin() {
    if (this.pending?.kind !== 'login') throw new Error('没有正在添加的 agy 账号。');
    const current = await this.credentials.read();
    await this.writeJournal({ ...this.pending, observed: current, observedSet: true });
    return current;
  }
  async finishLogin(success) {
    if (this.pending?.kind !== 'login') return null;
    await this.assertIdle();
    const current = await this.observeLogin();
    let id;
    if (success) id = await this.saveEntry(current, this.pending.name);
    await this.credentials.replace(current, this.pending.before);
    await this.clearJournal(); return id;
  }
  async recover({ force = false } = {}) {
    const raw = await read(this.journal);
    if (!raw) return;
    try {
      const task = JSON.parse(await this.codec.decrypt(raw));
      if (!['switch', 'login'].includes(task.kind) || !Object.hasOwn(task, 'before')) throw new Error();
      if (task.before) agyIdentity(task.before);
      this.pending = task;
      if (task.owner !== await this.owner()) {
        const destination = path.join(this.dataDir, 'backups', 'agy-foreign-' + crypto.randomUUID() + '.enc');
        await fs.mkdir(path.dirname(destination), { recursive: true }); await fs.rename(this.journal, destination);
        this.pending = null; this.warning = ''; return;
      }
      await this.assertIdle();
      const current = await this.credentials.read();
      const allowed = task.kind === 'switch' ? [task.before, task.after] : [task.before, null, ...(task.observedSet ? [task.observed] : [])];
      if (!force && !allowed.some(entry => sameCredential(current, entry))) throw new Error();
      if (force && !allowed.some(entry => sameCredential(current, entry))) {
        await atomicWrite(path.join(this.dataDir, 'backups', 'agy-unexpected-' + crypto.randomUUID() + '.enc'),
          await this.codec.encrypt(json({ owner: task.owner, entry: current })));
      }
      if (!sameCredential(current, task.before)) await this.credentials.replace(current, task.before);
      if (task.kind === 'switch' && task.storeBefore) await this.persist(task.storeBefore);
      await this.clearJournal();
    } catch { this.warning = '上次 agy 账号操作未完成，请关闭 agy 后恢复原登录。'; }
  }
}
