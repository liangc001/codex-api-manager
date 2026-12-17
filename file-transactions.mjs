import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicWrite } from './core.mjs';

export const fileDigest = text => crypto.createHash('sha256').update(JSON.stringify(text)).digest('hex');
const read = file => fs.readFile(file, 'utf8').catch(e => { if (e.code === 'ENOENT') return null; throw e; });
const pendingMessage = '上次切换尚未恢复，相关文件可能已被其他程序修改。请先核对配置并重试恢复。';

// The encrypted journal is durable before any configuration write. The store's commit
// marker is the commit point: cleanup failures must never roll back a committed switch.
export class FileTransaction {
  constructor(manager, namespace, files) {
    Object.assign(this, { manager, namespace, files });
    this.journal = path.join(manager.dataDir, `${namespace}-transaction.enc`);
    this.lock = this.journal + '.lock';
    this.scope = fileDigest([manager.origin, files.map(file => path.resolve(file))]);
    this.status = null;
  }
  async acquire() {
    await fs.mkdir(this.manager.dataDir, { recursive: true });
    const owner = { pid: process.pid, nonce: crypto.randomUUID() };
    try {
      const file = await fs.open(this.lock, 'wx', 0o600);
      try { await file.writeFile(JSON.stringify(owner)); } finally { await file.close(); }
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let previous;
      try { previous = JSON.parse(await read(this.lock)); } catch {}
      if (!Number.isInteger(previous?.pid) || previous.pid <= 0) throw new Error('切换锁文件异常，请核对后恢复。');
      let alive = true;
      try { process.kill(previous.pid, 0); } catch (e) { if (e.code === 'ESRCH') alive = false; }
      if (alive) throw new Error('另一个切换操作正在进行，请稍后重试。');
      // Do not unlink a lock that changed while its owner was being checked.
      if (await read(this.lock) !== JSON.stringify(previous)) throw new Error('切换锁已变化，请重试。');
      await fs.rm(this.lock);
      return this.acquire();
    }
    return async () => {
      if (await read(this.lock) === JSON.stringify(owner)) await fs.rm(this.lock, { force: true });
    };
  }
  async writeJournal(journal) {
    await atomicWrite(this.journal, await this.manager.codec.encrypt(JSON.stringify(journal)));
  }
  async writeFile(index, text) {
    if (text === null) await fs.rm(this.files[index], { force: true });
    else await atomicWrite(this.files[index], text);
  }
  async snapshot() { return Promise.all(this.files.map(read)); }
  validate(journal) {
    if (journal?.version !== 1 || journal.scope !== this.scope || typeof journal.id !== 'string'
      || !Array.isArray(journal.before) || journal.before.length !== this.files.length
      || journal.before.some(text => text !== null && typeof text !== 'string')
      || !Array.isArray(journal.after) || journal.after.length !== this.files.length
      || journal.after.some(hash => !/^[a-f0-9]{64}$/.test(hash))) throw new Error(pendingMessage);
  }
  async committed(journal) {
    // Re-read the durable store, including when persist threw after its rename succeeded.
    const raw = await read(this.manager.storePath);
    if (!raw) return false;
    return JSON.parse(raw).transactionCommits?.[this.namespace] === journal.id;
  }
  async settle(journal) {
    this.validate(journal);
    if (await this.committed(journal)) {
      await fs.rm(this.journal, { force: true });
      this.status = { resolved: true, message: '上次切换已完成。' };
      return;
    }
    // Validate the whole set before changing anything; preserve external edits.
    const current = await this.snapshot();
    if (current.some((text, i) => text !== journal.before[i] && fileDigest(text) !== journal.after[i])) throw new Error(pendingMessage);
    for (let i = 0; i < this.files.length; i++) {
      if (current[i] === journal.before[i]) continue;
      if (await read(this.files[i]) !== current[i]) throw new Error(pendingMessage);
      await this.writeFile(i, journal.before[i]);
    }
    if ((await this.snapshot()).some((text, i) => text !== journal.before[i])) throw new Error(pendingMessage);
    await fs.rm(this.journal, { force: true });
    this.status = { resolved: true, message: '已恢复上次未完成的切换。' };
  }
  async recoverLocked() {
    const raw = await read(this.journal);
    if (raw === null) { this.status = null; return; }
    const journal = JSON.parse(await this.manager.codec.decrypt(raw));
    await this.settle(journal);
  }
  async recover() {
    let release;
    try { release = await this.acquire(); await this.recoverLocked(); }
    catch { this.status = { resolved: false, message: pendingMessage }; }
    finally { await release?.(); }
    return this.status;
  }
  history() {
    return (this.manager.store.history || []).filter(h => h.scope === this.scope && h.time >= Date.now() - 30 * 86400000);
  }
  async restorePoint(id) {
    const history = this.history(), entry = history.find(h => h.id === id);
    if (!entry || this.status?.resolved === false) throw new Error('恢复点已失效或仍有未完成的切换。');
    const current = await this.snapshot();
    if (fileDigest(current) !== history[0].after) throw new Error('当前配置已被其他程序修改，已停止恢复。');
    const record = JSON.parse(await this.manager.codec.decrypt(entry.snapshot));
    if (record.scope !== this.scope || record.id !== id) throw new Error('恢复点不属于当前配置。');
    const target = [...record.values, ...current.slice(record.values.length)];
    const apply = () => this.run(current, target, { ...this.manager.store, lastBackup: null }, 'history');
    if (this.namespace === 'dsh') return this.manager.restoreForward(target, apply);
    return apply();
  }
  async run(before, after, nextStore, kind = this.namespace === 'codex-official' ? 'official' : 'api') {
    const release = await this.acquire();
    let journal, committed = false;
    const previous = this.manager.store;
    try {
      await this.recoverLocked();
      if ((await this.snapshot()).some((text, i) => text !== before[i])) throw new Error('配置已被其他程序修改，请刷新后重试。');
      journal = { version: 1, id: crypto.randomUUID(), scope: this.scope, before, after: after.map(fileDigest) };
      await this.writeJournal(journal);
      // Sequential writes are bounded; no asynchronous write can outlive rollback.
      for (let i = 0; i < this.files.length; i++) {
        const expected = before.map((text, j) => j < i ? after[j] : text);
        if ((await this.snapshot()).some((text, j) => text !== expected[j])) throw new Error('切换期间配置被其他程序修改。');
        if (before[i] !== after[i]) await this.writeFile(i, after[i]);
      }
      if ((await this.snapshot()).some((text, i) => text !== after[i])) throw new Error('切换期间配置被其他程序修改。');
      const history = this.history();
      if (before.some((value, i) => value !== after[i])) {
        const values = this.namespace === 'dsh' ? before.slice(0, 2) : before;
        const snapshot = await this.manager.codec.encrypt(JSON.stringify({ id: journal.id, scope: this.scope, values }));
        history.unshift({ id: journal.id, scope: this.scope, time: Date.now(), kind, snapshot, after: fileDigest(after) });
      }
      this.manager.store = { ...nextStore, history: history.slice(0, 30), transactionCommits: { ...previous.transactionCommits, [this.namespace]: journal.id } };
      await this.manager.persist();
      committed = true;
      this.status = null;
      try { await fs.rm(this.journal, { force: true }); }
      catch { this.status = { resolved: true, message: '切换已完成，将在下次启动清理恢复记录。' }; }
    } catch (error) {
      if (journal && (committed || await this.committed(journal).catch(() => false))) {
        this.manager.store = JSON.parse(await read(this.manager.storePath));
        this.status = { resolved: true, message: '切换已完成，将在下次启动清理恢复记录。' };
        return;
      }
      this.manager.store = previous;
      if (!journal && await read(this.journal) !== null) this.status = { resolved: false, message: pendingMessage };
      if (journal) {
        try { await this.settle(journal); }
        catch { this.status = { resolved: false, message: pendingMessage }; throw new Error(pendingMessage); }
      }
      throw error;
    } finally { await release(); }
  }
}
