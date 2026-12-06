export const usageRefreshIntervals = [0, 5, 15, 30, 60];

export class UsageSchedule {
  constructor(refresh, { setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
    Object.assign(this, { refresh, setTimer, clearTimer });
    this.minutes = 0;
  }

  configure(minutes) {
    if (!usageRefreshIntervals.includes(minutes)) throw new Error('自动刷新间隔无效。');
    if (this.minutes === minutes) return;
    this.minutes = minutes;
    this.clearTimer(this.timer);
    this.timer = undefined;
    this.controller?.abort();
    if (minutes && !this.running) this.schedule();
  }

  schedule() {
    this.timer = this.setTimer(() => {
      this.timer = undefined;
      const controller = new AbortController();
      this.controller = controller;
      this.running = Promise.resolve().then(() => this.refresh(controller.signal)).catch(() => {}).finally(() => {
        this.running = undefined;
        this.controller = undefined;
        if (this.minutes) this.schedule();
      });
      return this.running;
    }, this.minutes * 60_000);
    this.timer?.unref?.();
  }

  stop() {
    this.configure(0);
    return this.running;
  }
}
