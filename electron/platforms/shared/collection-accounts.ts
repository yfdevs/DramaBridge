import { formatISO } from "date-fns";
import type Store from "electron-store";
import cron from "node-cron";
import { z } from "zod";
import type { CollectionAccount, CollectionAccountInput } from "../../../src/platforms/shared/collection-accounts";
import { collectionSchedule } from "../../../src/platforms/shared/collection-schedules";
import { createValidatedStore } from "../../core/config-store";
import { trpcIpc } from "../../ipc";
import type { PlatformId } from "../registry";
import { loginToCollectionAccount, renameCollectionLogin, type ResolveLogin } from "./collection-login";
import { collectionLoginStatus } from "./collection-login-status";
import { sameAccountProfileId, validAccountProfileId } from "./account-profiles";

const lastStatesSchema = z.array(z.tuple([
  z.string(), z.enum(["logged-in", "login-required", "verification-required"]),
])).catch([]);
type AccountStore = { accounts: CollectionAccount[]; lastStates: z.infer<typeof lastStatesSchema> };
const accountSchema = z.object({
  accountId: z.string().trim().min(1),
  accountName: z.string().trim().min(1),
  cron: z.string().nullable().default(null),
  intervalDays: z.literal(3).optional(),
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
});

function withSchedule(input: CollectionAccountInput, previous?: CollectionAccount): CollectionAccount {
  if (previous && previous.cron === input.cron && previous.intervalDays === input.intervalDays) {
    return { ...previous, accountName: input.accountName };
  }
  if (!collectionSchedule(input.cron, input.intervalDays) || (input.cron !== null && !cron.validate(input.cron))) {
    throw new Error("请选择有效的采集频率");
  }
  return input.intervalDays ? { ...input, anchorDate: formatISO(new Date(), { representation: "date" }) } : input;
}

export function registerCollectionAccountHandlers(platform: PlatformId, resolveLogin: ResolveLogin) {
  // Keep collection targets separate from the platform's sign-in accounts.
  let store: Store<AccountStore> | undefined;
  const getStore = () => store ??= createValidatedStore<AccountStore>({
    name: `${platform}-collection-accounts`,
    defaults: { accounts: [], lastStates: [] },
  });
  const list = () => {
    const result = accountListSchema.safeParse(getStore().get("accounts"));
    if (!result.success) throw new Error("采集账号列表格式异常，请检查本地数据");
    return result.data;
  };
  const lastStates = () => lastStatesSchema.parse(getStore().get("lastStates", []));
  const find = (accounts: CollectionAccount[], id: unknown) => {
    const index = accounts.findIndex(item => item.accountId === id);
    if (index === -1) throw new Error("当前平台没有这个采集账号");
    return index;
  };
  const save = (accounts: CollectionAccount[]) => {
    getStore().set("accounts", accounts);
    return accounts;
  };

  trpcIpc.handle(`${platform}:collection-accounts:list`, list);
  trpcIpc.handle(`${platform}:collection-accounts:status`, async () => {
    const history = new Map(lastStates());
    const statuses = await Promise.all(list().map(({ accountId }) =>
      collectionLoginStatus(platform, accountId, resolveLogin, history.get(accountId))));
    let changed = false;
    for (const { accountId, state } of statuses) {
      if (state === "not-logged-in") {
        if (history.delete(accountId)) changed = true;
      } else if ((state === "logged-in" || state === "login-required" || state === "verification-required")
        && history.get(accountId) !== state) {
        history.set(accountId, state);
        changed = true;
      }
    }
    if (changed) {
      // A row may have been deleted while a live browser was being checked.
      const current = new Set(list().map(item => item.accountId));
      getStore().set("lastStates", [...history].filter(([id]) => current.has(id)));
    }
    return statuses;
  });
  trpcIpc.handle(`${platform}:collection-accounts:add`, (_event, input: unknown) => {
    const account = addSchema.safeParse(input);
    if (!account.success) {
      const field = account.error.issues[0]?.path[0];
      throw new Error(field === "cron" || field === "intervalDays" ? "请选择有效的采集频率" : "请填写账号 ID 和账号名称");
    }
    if (!validAccountProfileId(account.data.accountId)) throw new Error("账号 ID 无效，无法用作浏览器账号");
    const accounts = list();
    if (accounts.some(item => sameAccountProfileId(item.accountId, account.data.accountId))) {
      throw new Error("此账号 ID 已在当前平台的采集列表中");
    }
    accounts.unshift(withSchedule(account.data));
    return save(accounts);
  });
  trpcIpc.handle(`${platform}:collection-accounts:update`, (_event, id: unknown, input: unknown) => {
    const accounts = list();
    const index = find(accounts, id);
    const previous = accounts[index];
    const settings = updateSchema.safeParse(input);
    if (!settings.success) {
      const issue = settings.error.issues[0];
      if (issue?.code === "unrecognized_keys" && issue.keys.includes("accountId")) throw new Error("账号 ID 不允许修改");
      if (issue?.path[0] === "accountName") throw new Error("请填写账号名称");
      throw new Error("请选择有效的采集频率");
    }
    const updated = withSchedule({ ...settings.data, accountId: previous.accountId }, previous);
    accounts[index] = updated;
    save(accounts);
    if (previous.accountName !== updated.accountName) renameCollectionLogin(platform, updated);
    return accounts;
  });
  trpcIpc.handle(`${platform}:collection-accounts:delete`, (_event, id: unknown) => {
    // The instance still owns its browser profile and may be running tasks.
    const accounts = list();
    accounts.splice(find(accounts, id), 1);
    getStore().set({ accounts, lastStates: lastStates().filter(([accountId]) => accountId !== id) });
    return accounts;
  });
  trpcIpc.handle(`${platform}:collection-accounts:login`, async (_event, id: unknown) => {
    const accounts = list();
    const account = accounts[find(accounts, id)];
    if (!validAccountProfileId(account.accountId)) throw new Error("账号 ID 无效，无法打开登录窗口");
    await loginToCollectionAccount(platform, account, resolveLogin);
  });
  return list;
}
