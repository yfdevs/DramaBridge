export class RepairWorker {
  private timer?: ReturnType<typeof setInterval>;
  private root = "";
  private waiting?: { reason: string; since: number; last: number };
  private pending = Promise.resolve();
  busy = false;
  quitting = false;
  retrying = false;

  constructor(private readonly deps: {
    save: (root: string) => void;
    prepare: () => Promise<string>;
    process: (root: string) => Promise<void>;
    blocked: () => boolean;
    closeIdle: () => Promise<void>;
    onWait?: (reason: string, elapsedMs: number) => void;
    log: (message: string, error?: unknown) => void;
  }) {}

  get running() { return !!this.timer; }

  private schedule() {
    clearInterval(this.timer);
    this.timer = setInterval(() => void this.tick(), this.retrying ? 10_000 : 30_000);
    this.timer.unref();
  }

  private enable(root: string) {
    this.root = root;
    this.schedule();
    setImmediate(() => void this.tick());
  }

  restore(saved: string, current: string) {
    if (!saved || this.quitting) return;
    if (saved !== current) {
      this.deps.save("");
      this.deps.log("改剧目录已变化，未自动恢复改剧服务");
      return;
    }
    this.enable(saved);
    this.deps.log("应用重启，已恢复拼多多改剧服务");
  }

  private disable() {
    clearInterval(this.timer);
    this.timer = undefined;
    this.waiting = undefined;
    this.retrying = false;
  }

  quit() {
    this.quitting = true;
    this.disable();
  }

  // Serialize UI and MCP switches, including directory preparation and browser cleanup.
  setRunning(enabled: boolean, source: string) {
    const change = this.pending.then(async () => {
      if (enabled) {
        if (this.quitting) throw Error("应用正在退出，无法启动改剧服务");
        if (this.running) return;
        if (this.busy) throw Error("改剧服务正在停止，请等当前任务完成后再启动");
        const root = await this.deps.prepare();
        if (this.quitting) throw Error("应用正在退出，无法启动改剧服务");
        this.deps.save(root);
        this.enable(root);
        this.deps.log(source + "启动拼多多改剧服务");
      } else {
        this.disable();
        this.deps.log(source + "停止拼多多改剧服务");
        try { this.deps.save(""); }
        finally { await this.deps.closeIdle(); }
      }
    });
    this.pending = change.catch(() => undefined);
    return change;
  }

  async tick() {
    if (!this.running) return;
    if (this.busy || this.deps.blocked()) {
      const reason = this.busy ? "后台上一轮尚未结束" : "后台等待前台写入结束";
      const now = Date.now();
      if (this.waiting?.reason !== reason) {
        this.waiting = { reason, since: now, last: now };
        this.deps.onWait?.(reason, 0);
      } else if (now - this.waiting.last >= 300_000) {
        this.waiting.last = now;
        this.deps.onWait?.(reason, now - this.waiting.since);
      }
      return;
    }
    if (this.waiting) this.deps.onWait?.("后台恢复巡检", Date.now() - this.waiting.since);
    this.waiting = undefined;
    this.busy = true;
    const wasRetrying = this.retrying;
    try {
      await this.deps.process(this.root);
      if (this.retrying) this.deps.log("改剧后台队列检查已恢复");
      this.retrying = false;
    } catch (error) {
      this.retrying = this.running;
      this.deps.log("改剧后台队列检查失败", error);
    } finally {
      this.busy = false;
      if (this.running && wasRetrying !== this.retrying) this.schedule();
      if (!this.running) await this.deps.closeIdle().catch(error => this.deps.log("关闭空闲改剧浏览器失败", error));
    }
  }
}
