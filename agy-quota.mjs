import { agyIdentity } from './agy.mjs';

const clean = value => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 120).trim() : '';
const date = value => typeof value === 'string' && value.length <= 40 && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;

// Only the official quota command payload is allowed into UI/persistence.
// The CLI's response, conversation ID, token counters and diagnostics are omitted.
export function parseAgyQuota(value) {
  const groups = value?.command?.name === 'usage' ? value.command.data?.groups : null;
  if (!Array.isArray(groups) || groups.length > 20) throw new Error('未获取到额度，请检查 agy 登录并更新 agy 后重试。');
  let count = 0;
  return groups.map((group, index) => {
    if (!Array.isArray(group?.buckets) || (count += group.buckets.length) > 100) throw new Error('额度数据格式异常，请稍后重试。');
    return { name: clean(group.name) || `额度组 ${index + 1}`, buckets: group.buckets.map((bucket, i) => ({
      id: clean(bucket?.id) || String(i), name: clean(bucket?.name) || '可用额度', window: clean(bucket?.window),
      remaining: typeof bucket?.remaining_fraction === 'number' && Number.isFinite(bucket.remaining_fraction) && bucket.remaining_fraction >= 0 && bucket.remaining_fraction <= 1
        ? bucket.remaining_fraction : null,
      resetAt: date(bucket?.reset_time),
    })) };
  }).filter(group => group.buckets.length);
}

function snapshot(value, identity) {
  if (!value || value.identity !== identity || !date(value.checkedAt) || !Array.isArray(value.groups)) return null;
  try {
    const groups = parseAgyQuota({ command: { name: 'usage', data: { groups: value.groups.map(group => ({ name: group.name,
      buckets: group.buckets.map(bucket => ({ id: bucket.id, name: bucket.name, window: bucket.window, remaining_fraction: bucket.remaining, reset_time: bucket.resetAt })) })) } } });
    return { checkedAt: value.checkedAt, groups };
  } catch { return null; }
}

export class AgyQuota {
  constructor({ accounts, query, now = () => Date.now() }) {
    Object.assign(this, { accounts, query, now }); this.phase = 'idle'; this.error = ''; this.current = null;
  }
  get busy() { return !!this.controller; }
  cancel() { this.controller?.abort(); }
  assertReady() {
    if (this.accounts.pending || this.accounts.warning) throw new Error('请先完成或恢复账号登录。');
  }
  async refresh({ signal, readyProxy } = {}) {
    if (this.busy) throw new Error('额度正在刷新。');
    const controller = new AbortController(); this.controller = controller; this.error = ''; this.phase = 'preparing';
    const combined = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
    const check = () => { if (combined.aborted) throw new Error('已取消额度查询。'); };
    try {
      const identity = await this.accounts.exclusive(async () => {
        check();
        this.assertReady();
        const current = agyIdentity(await this.accounts.credentials.read());
        if (!current) throw new Error('请先登录 agy。');
        return current;
      });
      check();
      const raw = await this.query({ signal: combined, readyProxy, onReady: () => { this.phase = 'fetching'; } });
      check(); const groups = parseAgyQuota(raw);
      await this.accounts.exclusive(async () => {
        check(); this.assertReady();
        const after = agyIdentity(await this.accounts.credentials.read());
        if (after?.email !== identity.email || after?.identity !== identity.identity) throw new Error('查询期间登录已变化，请重新刷新。');
        const quota = { identity: identity.identity, checkedAt: new Date(this.now()).toISOString(), groups };
        const row = this.accounts.store.accounts.find(row => row.email === identity.email && agyIdentity(row.entry).identity === identity.identity);
        if (row) await this.accounts.persist({ ...this.accounts.store,
          accounts: this.accounts.store.accounts.map(item => item === row ? { ...item, quota } : item) });
        this.current = quota;
      });
      return { ok: true };
    } catch (error) {
      if (combined.aborted) return { canceled: true };
      if (!readyProxy) this.error = error.message;
      throw error;
    } finally { this.controller = null; this.phase = 'idle'; }
  }
  async view(state) {
    let identity;
    try { identity = agyIdentity(this.accounts.pending?.kind === 'login' ? this.accounts.pending.before : await this.accounts.credentials.read({ cached: true })); } catch {}
    const expose = quota => quota && ({ ...quota, stale: this.now() - Date.parse(quota.checkedAt) > 5 * 60000 || Date.parse(quota.checkedAt) - this.now() > 60000 || quota.groups.some(group =>
      group.buckets.some(bucket => bucket.remaining !== 1 && bucket.resetAt && Date.parse(bucket.resetAt) <= this.now())) });
    const accounts = state.accounts.map(account => {
      const row = this.accounts.store.accounts.find(item => item.id === account.id);
      return { ...account, quota: expose((account.active ? snapshot(this.current, agyIdentity(row.entry).identity) : null) || snapshot(row?.quota, agyIdentity(row.entry).identity)) };
    });
    const saved = accounts.find(account => account.active)?.quota;
    return { accounts, currentQuota: expose(snapshot(this.current, identity?.identity)) || saved || null,
      quotaState: { busy: this.busy, phase: this.phase, error: this.error, canRefresh: !!identity && !this.accounts.pending && !this.accounts.warning } };
  }
}
