import PQueue from "p-queue";

type Command = { action: string; accountKey?: unknown; topic?: unknown; target?: unknown };

// "get" also updates audit information in history.jsonl, so it needs a write lock.
const reads = new Set(["list", "find", "audit_catalog", "bound_videos", "status", "upload_issues"]);
const browserControl = new Set(["login", "check_login"]);

function topicOf(command: Command) {
  if (command.action !== "next") return command.topic;
  const target = command.target;
  return target && typeof target === "object" && "topic" in target ? target.topic : undefined;
}

function conflicts(a: Command, b: Command) {
  if (a.accountKey !== b.accountKey) return false;
  if (browserControl.has(a.action) || browserControl.has(b.action)) return true;
  if (reads.has(a.action) || reads.has(b.action)) return false;
  // Discovery by title/automatic selection cannot know its topic before opening the account.
  const left = topicOf(a);
  const right = topicOf(b);
  return !left || !right || left === right;
}

export class RepairScheduler {
  private queue = new PQueue({ concurrency: 3 });
  private reservations = new Set<Command>();
  private pass?: { interrupted: boolean; done: Promise<void> };
  private generation = 0;

  get writing() {
    return [...this.reservations].some(item => !reads.has(item.action));
  }

  cancelPending() {
    this.generation++;
    if (this.pass) this.pass.interrupted = true;
  }

  // Queue passes also write journals between browser commands. Finish that work
  // before admitting a foreground writer, and never resume a stale snapshot.
  async background(run: (interrupted: () => boolean) => Promise<void>) {
    if (this.writing || this.pass) return;
    let finish!: () => void;
    const pass = { interrupted: false, done: new Promise<void>(resolve => { finish = resolve; }) };
    this.pass = pass;
    try { await run(() => pass.interrupted); }
    finally {
      this.pass = undefined;
      finish();
    }
  }

  async run<T>(command: Command, worker: Command | undefined, task: (claim: (topic: string) => void) => Promise<T>): Promise<T> {
    const reservation = { ...command };
    const excluded = new Set<unknown>();
    for (const active of [...this.reservations, worker]) {
      if (!active || !conflicts(reservation, active)) continue;
      // Discovery only reads. Remember even writers that finish during the lookup:
      // their old history may already be part of the selection snapshot.
      if (command.action === "next" && !topicOf(command) && topicOf(active)) {
        excluded.add(topicOf(active));
        continue;
      }
      throw Error(active === worker ? "后台正在处理该剧或账号，请等当前操作完成后再试" :
        "该剧或账号有冲突的操作正在进行，请勿重复提交");
    }
    if (this.queue.size >= 12) throw Error("改剧队列已满，请稍后再试");
    const generation = this.generation;
    this.reservations.add(reservation);
    const pass = this.pass;
    const write = !reads.has(command.action);
    if (write && pass) pass.interrupted = true;
    try {
      return await this.queue.add(async () => {
        if (write && pass && !worker) await pass.done;
        if (generation !== this.generation) throw Error("改剧服务已停止，已取消排队中的操作");
        return task(topic => {
          if (excluded.has(topic)) throw Error("该剧正在处理或进度已变化，请刷新后再领取");
          reservation.target = { topic };
        });
      });
    } finally {
      this.reservations.delete(reservation);
    }
  }
}
