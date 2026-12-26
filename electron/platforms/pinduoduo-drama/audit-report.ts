import { z } from "zod";

type Runner = (request: { action: string } & Record<string, unknown>) => Promise<Record<string, unknown>>;
const topic = z.object({ topic: z.string(), title: z.string(), count: z.number().int(),
  auditStatus: z.number().int(), reason: z.string().optional() });
const catalog = z.object({ uid: z.string(), checkedAt: z.string(), pages: z.number(), rows: z.array(topic) });
const repair = z.object({
  accountKey: z.string(), uid: z.string(), topic: z.string(), title: z.string(),
  rebuild: z.object({ phase: z.string(), newTopic: z.string().optional() }).optional(),
  episodes: z.array(z.object({ stage: z.string() })),
});
const labels = new Map([[0, "待完结"], [1, "审核通过"], [2, "审核失败"], [3, "审核中"]]);
const percent = (n: number, total: number) => total ? Math.round(10000 * n / total) / 100 : null;
export function auditCounts(rows: { auditStatus: number }[]) {
  const counts = { passed: 0, failed: 0, reviewing: 0, unfinished: 0, unknown: 0 };
  for (const { auditStatus } of rows) {
    if (auditStatus === 1) counts.passed++;
    else if (auditStatus === 2) counts.failed++;
    else if (auditStatus === 3) counts.reviewing++;
    else if (auditStatus === 0) counts.unfinished++;
    else counts.unknown++;
  }
  const decided = counts.passed + counts.failed;
  return { total: rows.length, ...counts, decided, decidedPassPercent: percent(counts.passed, decided),
    allPassPercent: percent(counts.passed, rows.length) };
}

export async function auditReport(run: Runner, options: Record<string, unknown>) {
  async function read(request: Parameters<Runner>[0]) {
    try { return await run(request); }
    catch (error) {
      if (!(error instanceof Error && /fetch failed|net::ERR_CONNECTION|网络连接中断/.test(error.message))) throw error;
      await new Promise(resolve => setTimeout(resolve, 1500));
      return run(request);
    }
  }
  const history = z.array(repair).parse((await run({ action: "history" })).rows)
    .filter(d => !options.accountKey || d.accountKey === options.accountKey);
  type Target = { accountKey: string; uid: string; topic: string; title: string };
  const links = new Map<string, string>();
  for (const d of history) {
    if (d.rebuild?.newTopic) links.set(d.uid + "/" + d.topic, d.rebuild.newTopic);
  }
  const targets = new Map<string, Target>();
  const pending = new Map<string, Target>();
  for (const d of history) {
    let id = d.topic;
    const seen = new Set<string>();
    while (links.has(d.uid + "/" + id)) {
      if (seen.has(id)) throw Error("重建记录存在循环，请核对剧 ID");
      seen.add(id);
      id = links.get(d.uid + "/" + id)!;
    }
    const key = d.uid + "/" + id;
    const target = { accountKey: d.accountKey, uid: d.uid, topic: id, title: d.title };
    const done = d.episodes.length && (!d.rebuild || d.rebuild.phase === "done") &&
      d.episodes.every(e => e.stage === "replaced" || e.stage === "rebuilt");
    if (!done) pending.set(key, target);
    else if (!targets.has(key) || d.topic === id) targets.set(key, target);
  }
  // An older successful attempt cannot stand in for a new cut still in progress.
  for (const key of pending.keys()) targets.delete(key);
  const groups = new Map<string, Target[]>();
  for (const target of targets.values()) {
    const key = target.accountKey + "/" + target.uid;
    const group = groups.get(key) ?? [];
    group.push(target);
    groups.set(key, group);
  }

  const rows = [];
  const errors = [];
  const missing = [];
  const coverage = [];
  for (const group of groups.values()) {
    const { accountKey, uid } = group[0];
    const topics = group.map(d => d.topic);
    try {
      const data = catalog.parse(await read({ action: "audit_catalog", accountKey, uid, topics }));
      if (data.uid !== uid) throw Error("登录达人不匹配");
      const byId = new Map(data.rows.map(row => [row.topic, row]));
      if (byId.size !== data.rows.length) throw Error("平台返回重复的剧 ID");
      coverage.push({ accountKey, uid, checkedAt: data.checkedAt, pages: data.pages, requested: topics.length });
      for (const target of group) {
        const row = byId.get(target.topic);
        if (!row) missing.push(target);
        else rows.push({ ...target, ...row, statusName: labels.get(row.auditStatus) ?? null });
      }
    } catch (error) {
      errors.push({ accountKey, uid, topics, error: (error instanceof Error ? error.message : String(error))
        .replace(/https?:\/\/\S+/g, "[平台地址]").slice(0, 220) });
    }
  }
  const filtered = rows.filter(r => options.auditStatus === undefined || r.auditStatus === options.auditStatus);
  const offset = Number(options.offset ?? 0), limit = Number(options.limit ?? 50);
  const reasons = new Map<string, number>();
  for (const row of rows) if (row.auditStatus === 2) {
    const reason = row.reason || "平台未提供原因";
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  }
  return {
    scope: "repairs", complete: !errors.length && !missing.length, coverage, errors, missing,
    completedCount: targets.size, inProgress: [...pending.values()], summary: auditCounts(rows),
    rejectionReasons: [...reasons].map(([reason, count]) => ({ reason, count })),
    matched: filtered.length, nextOffset: offset + limit < filtered.length ? offset + limit : null,
    rows: filtered.slice(offset, offset + limit),
  };
}
