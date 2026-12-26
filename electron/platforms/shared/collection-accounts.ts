import { formatISO } from "date-fns";
import type Store from "electron-store";
import cron from "node-cron";
import { z } from "zod";
import type { CollectionAccount, CollectionAccountInput, CollectionResult } from "../../../src/platforms/shared/collection-accounts";
import { supportsPlaybackDays } from "../../../src/platforms/shared/collection-accounts";
import { collectionSchedule } from "../../../src/platforms/shared/collection-schedules";
import { createValidatedStore } from "../../core/config-store";
import { emitIpcEvent, trpcIpc } from "../../ipc";
import { logMain } from "../../main-logger";
import { collectionAccountHint, collectionErrorMessage } from "./collection-trace";
import type { PlatformId } from "../registry";
import { loginToCollectionAccount, renameCollectionLogin, type ResolveLogin } from "./collection-login";
import { collectionLoginStatus } from "./collection-login-status";
import { sameAccountProfileId, validAccountProfileId } from "./account-profiles";

const lastStatesSchema = z.array(z.tuple([
  z.string(), z.enum(["logged-in", "login-required", "verification-required"]),
])).catch([]);
const resultSchema = z.object({
  accountId: z.string(), outcome: z.enum(["success", "failed", "skipped"]),
  finishedAt: z.int().positive(), lastSuccessAt: z.int().positive().optional(),
  runId: z.uuid(), stage: z.string(), message: z.string().optional(),
});
type AccountStore = { accounts: CollectionAccount[]; lastStates: z.infer<typeof lastStatesSchema>; results: CollectionResult[] };
const accountSchema = z.object({
  accountId: z.string().trim().min(1),
  accountName: z.string().trim().min(1),
  cron: z.string().nullable().default(null),
  intervalDays: z.literal(3).optional(),
  customCron: z.literal(true).optional(),
  playbackDays: z.union([z.literal(1), z.literal(7)]).optional(),
  anchorDate: z.iso.date().optional(),
});
// Keep older frequencies readable and unchanged when only the name is edited.
const accountListSchema = z.array(accountSchema.refine(account =>
  !account.intervalDays || (account.anchorDate && collectionSchedule(account.cron, account.intervalDays))));
const addSchema = accountSchema.omit({ anchorDate: true });
const updateSchema = z.strictObject({
  accountName: accountSchema.shape.accountName,
  cron: z.string().nullable(),
  intervalDays: accountSchema.shape.intervalDays,
  customCron: accountSchema.shape.customCron,
  playbackDays: accountSchema.shape.playbackDays,
});

function withSchedule(input: CollectionAccountInput, previous?: CollectionAccount): CollectionAccount {
  if (input.customCron) {
    const expression = input.cron?.trim().replace(/\s+/g, " ");
    if (!expression || input.intervalDays || expression.length > 128 || expression.split(" ").length !== 5 ||
      !/^[0-9*,/ -]+$/.test(expression) || !cron.validate(expression)) {
      throw new Error("采集频率无效，请输入五段数字 Cron，例如 0 0 * * * 表示每天零点");
    }
    input.cron = expression;
    if (!collectionSchedule(expression)) return input;
    delete input.customCron;
  }
  if (previous && previous.cron === input.cron && previous.intervalDays === input.intervalDays) {
    return { ...previous, ...input };
  }
  if (!collectionSchedule(input.cron, input.intervalDays) || (input.cron !== null && !cron.validate(input.cron))) {
    throw new Error("请选择有效的采集频率");
  }
  return input.intervalDays ? { ...input, anchorDate: formatISO(new Date(), { representation: "date" }) } : input;
}

function createAccountService(platform: PlatformId, resolveLogin: ResolveLogin) {
  const confirmedUntil = new Map<string, number>();
  const progress = new Map<string, string>();
  function setProgress(accountId: string, label?: string) {
    if (progress.get(accountId) === label) return;
    if (label) progress.set(accountId, label);
    else progress.delete(accountId);
    emitIpcEvent(`${platform}:collection-accounts:progress`, { accountId, progress: label });
  }
  function checkPlaybackDays(days: number | undefined) {
    if (days !== undefined && !supportsPlaybackDays(platform)) throw new Error("当前平台不支持选择播放量统计周期");
  }
  // Keep collection targets separate from the platform's sign-in accounts.
  let store: Store<AccountStore> | undefined;
  const getStore = () => store ??= createValidatedStore<AccountStore>({
    name: `${platform}-collection-accounts`,
    defaults: { accounts: [], lastStates: [], results: [] },
  });
  const list = () => {
    const result = accountListSchema.safeParse(getStore().get("accounts"));
    if (!result.success) throw new Error("采集账号列表格式异常，请检查本地数据");
    return result.data;
  };
  const lastStates = () => lastStatesSchema.parse(getStore().get("lastStates", []));
  const results = () => z.array(resultSchema).catch([]).parse(getStore().get("results", []));
  function recordResult(input: Omit<CollectionResult, "finishedAt" | "lastSuccessAt">) {
    try {
      if (!list().some(item => item.accountId === input.accountId)) return;
      const previous = results();
      const finishedAt = Date.now();
      const lastSuccessAt = input.outcome === "success" ? finishedAt
        : previous.find(item => item.accountId === input.accountId)?.lastSuccessAt;
      const result = { ...input, finishedAt, lastSuccessAt };
      getStore().set("results", [result, ...previous.filter(item => item.accountId !== input.accountId)]);
      emitIpcEvent(`${platform}:collection-accounts:result`, result);
    } catch {
      // A local history write must never cause a successful backend import to be replayed.
      logMain("warn", platform + " 采集结果保存失败", { runId: input.runId }, "collection");
    }
  }
  const find = (accounts: CollectionAccount[], id: unknown) => {
    const index = accounts.findIndex(item => item.accountId === id);
    if (index === -1) throw new Error("当前平台没有这个采集账号");
    return index;
  };
  const save = (accounts: CollectionAccount[]) => {
    getStore().set("accounts", accounts);
    emitIpcEvent(`${platform}:collection-accounts:changed`);
    return accounts;
  };

  async function status(id?: string) {
    const accounts = list();
    const targets = id === undefined ? accounts : [accounts[find(accounts, id)]];
    const previous = new Map(lastStates());
    const statuses = await Promise.all(targets.map(({ accountId }) =>
      collectionLoginStatus(platform, accountId, resolveLogin, previous.get(accountId), confirmedUntil.get(accountId))));
    // Merge with concurrent checks for other accounts.
    const history = new Map(lastStates());
    let changed = false;
    for (const result of statuses) {
      // A rate limit is a live page signal, not a permanent account restriction.
      const { accountId } = result;
      const label = progress.get(accountId);
      if (label) result.progress = label;
      const state = result.state === "rate-limited" ? "verification-required" : result.state;
      // A later collection or another check may already have confirmed a newer state.
      if (history.get(accountId) !== previous.get(accountId)) {
        const latest = history.get(accountId);
        result.state = latest === "logged-in" && !result.active ? "last-logged-in" : latest ?? "unknown";
        continue;
      }
      if (state === "not-logged-in") {
        if (history.delete(accountId)) changed = true;
      } else if ((state === "logged-in" || state === "login-required" || state === "verification-required")
        && history.get(accountId) !== state) {
        history.set(accountId, state);
        changed = true;
      }
      if (state === "last-logged-in" && (confirmedUntil.get(accountId) ?? 0) > Date.now()) {
        result.state = "logged-in";
      } else if (state !== "logged-in") confirmedUntil.delete(accountId);
    }
    if (changed) {
      // A row may have been deleted while a live browser was being checked.
      const current = new Set(list().map(item => item.accountId));
      getStore().set("lastStates", [...history].filter(([id]) => current.has(id)));
    }
    return statuses;
  }
  function add(input: unknown) {
    const account = addSchema.safeParse(input);
    if (!account.success) {
      const field = account.error.issues[0]?.path[0];
      if (field === "playbackDays") throw new Error("请选择有效的播放量统计周期");
      throw new Error(field === "cron" || field === "intervalDays" ? "请选择有效的采集频率" : "请填写账号 ID 和账号名称");
    }
    checkPlaybackDays(account.data.playbackDays);
    if (!validAccountProfileId(account.data.accountId)) throw new Error("账号 ID 无效，无法用作浏览器账号");
    const accounts = list();
    if (accounts.some(item => sameAccountProfileId(item.accountId, account.data.accountId))) {
      throw new Error("此账号 ID 已在当前平台的采集列表中");
    }
    accounts.unshift(withSchedule(account.data));
    return save(accounts);
  }
  function update(id: unknown, input: unknown) {
    const accounts = list();
    const index = find(accounts, id);
    const previous = accounts[index];
    const settings = updateSchema.safeParse(input);
    if (!settings.success) {
      const issue = settings.error.issues[0];
      if (issue?.code === "unrecognized_keys" && issue.keys.includes("accountId")) throw new Error("账号 ID 不允许修改");
      if (issue?.path[0] === "accountName") throw new Error("请填写账号名称");
      if (issue?.path[0] === "playbackDays") throw new Error("请选择有效的播放量统计周期");
      throw new Error("请选择有效的采集频率");
    }
    checkPlaybackDays(settings.data.playbackDays);
    const updated = withSchedule({ ...settings.data, accountId: previous.accountId }, previous);
    if (previous.playbackDays && !settings.data.playbackDays) updated.playbackDays = previous.playbackDays;
    accounts[index] = updated;
    save(accounts);
    if (previous.accountName !== updated.accountName) renameCollectionLogin(platform, updated);
    return accounts;
  }
  function remove(id: unknown) {
    return removeMany([id]);
  }
  function removeMany(input: unknown) {
    // The instance still owns its browser profile and may be running tasks.
    const ids = new Set(z.array(z.string().min(1)).min(1).parse(input));
    const current = list();
    const accounts = current.filter(account => !ids.has(account.accountId));
    if (current.length - accounts.length !== ids.size) throw new Error("当前平台没有这个采集账号，请刷新后重试");
    getStore().set({ accounts, lastStates: lastStates().filter(([accountId]) => !ids.has(accountId)),
      results: results().filter(item => !ids.has(item.accountId)) });
    for (const id of ids) confirmedUntil.delete(id);
    emitIpcEvent(`${platform}:collection-accounts:changed`);
    return accounts;
  }
  async function openLogin(id: unknown) {
    const accounts = list();
    const account = accounts[find(accounts, id)];
    if (!validAccountProfileId(account.accountId)) throw new Error("账号 ID 无效，无法打开登录窗口");
    let pending = false;
    let last = "";
    const accountHint = collectionAccountHint(account.accountId);
    return loginToCollectionAccount(platform, account, resolveLogin, () => {
      if (pending) return;
      pending = true;
      void status(account.accountId).then(([result]) => {
        const key = result.state + ":" + result.active;
        if (last !== key) {
          logMain("info", platform + " 采集登录状态变化", {
            accountHint, loginState: result.state, active: result.active,
          }, "collection");
          emitIpcEvent(`${platform}:collection-accounts:login-state`, result);
        }
        last = key;
      }).catch(() => undefined).finally(() => { pending = false; });
    });
  }
  async function login(id: unknown) {
    const accountHint = collectionAccountHint(typeof id === "string" ? id : undefined);
    logMain("info", platform + " 采集账号手动登录", { accountHint }, "collection");
    try {
      const close = await openLogin(id);
      logMain("info", platform + (close ? " 采集登录页已新建" : " 采集登录页已复用"), { accountHint }, "collection");
    } catch (error) {
      logMain("error", platform + " 采集登录页打开失败", { accountHint, message: collectionErrorMessage(error) }, "collection");
      throw error;
    }
  }
  function rememberLogin(id: string, state: "logged-in" | "login-required" | "verification-required" | "unknown" = "logged-in") {
    const history = new Map(lastStates());
    if (!list().some(row => row.accountId === id)) return;
    if (state === "logged-in") confirmedUntil.set(id, Date.now() + 2 * 60 * 60_000);
    else confirmedUntil.delete(id);
    if (state === "unknown") {
      if (history.delete(id)) getStore().set("lastStates", [...history]);
    } else if (history.get(id) !== state) {
      history.set(id, state);
      getStore().set("lastStates", [...history]);
    }
    emitIpcEvent(`${platform}:collection-accounts:login-state`, { accountId: id, state });
  }
  return { list, status, results, recordResult, add, update, remove, removeMany, login, openLogin, rememberLogin, setProgress };
}

const services = new Map<PlatformId, ReturnType<typeof createAccountService>>();
export const collectionAccountServices: ReadonlyMap<PlatformId, ReturnType<typeof createAccountService>> = services;

export function registerCollectionAccountHandlers(platform: PlatformId, resolveLogin: ResolveLogin) {
  const service = createAccountService(platform, resolveLogin);
  services.set(platform, service);
  trpcIpc.handle(`${platform}:collection-accounts:list`, service.list);
  trpcIpc.handle(`${platform}:collection-accounts:status`, () => service.status());
  trpcIpc.handle(`${platform}:collection-accounts:results`, service.results);
  trpcIpc.handle(`${platform}:collection-accounts:add`, (_, input: unknown) => service.add(input));
  trpcIpc.handle(`${platform}:collection-accounts:update`, (_, id: unknown, input: unknown) => service.update(id, input));
  trpcIpc.handle(`${platform}:collection-accounts:delete`, (_, id: unknown) => service.remove(id));
  trpcIpc.handle(`${platform}:collection-accounts:delete-many`, (_, ids: unknown) => service.removeMany(ids));
  trpcIpc.handle(`${platform}:collection-accounts:login`, (_, id: unknown) => service.login(id));
  return service.list;
}
