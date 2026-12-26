import { StatusTag } from "@/components/ui/status-tag";
import { RefreshIcon, UndoIcon } from "@/components/ui/solar-icons";
import { StateView } from "@/components/ui/state-view";
import { ManagementTableSkeleton } from "@/pages/shared/management-skeleton";
import { FilterSearchField, FilterToolbar } from "@/components/filter-controls";
import { useNotification } from "@/hooks/use-notification";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { OverflowText } from "@/components/ui/overflow-text";
import { ListFilterMenu } from "@/components/list-filter-menu";
import { RuntimeCells } from "./instance-status";
import { AccountActions, type AccountControls } from "./account-actions";
export type { AccountControls } from "./account-actions";
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
type Account = {
  accountId: string;
  accountName: string;
  status?: string;
  loginAccount?: string | null;
};
export function useAccountSelection<T>(service: {
  listAccounts: () => Promise<Account[]>;
  start: (ids: string[]) => Promise<T>;
  status: () => Promise<T>;
  stop: () => Promise<T>;
}) {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [fetching, setFetching] = useState(true);
  const [error, setError] = useState("");
  const refresh = useCallback(async () => {
    setFetching(true);
    setError("");
    try {
      const next = await service.listAccounts();
      const normalized = next.map((account) => ({
        ...account,
        accountId: String(account.accountId),
      }));
      setAccounts(normalized);
      setSelected((ids) =>
        ids.filter((id) => normalized.some((a) => a.accountId === id && enabled(a))),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setFetching(false);
    }
  }, [service]);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  const selectedService = useMemo(
    () => ({ ...service, start: () => service.start(selected) }),
    [service, selected],
  );
  return {
    accounts,
    selected,
    setSelected,
    fetching,
    error,
    refresh,
    service: selectedService,
    startDisabled: fetching || !!error || !selected.length,
  };
}
type Selection = Pick<
  ReturnType<typeof useAccountSelection>,
  "accounts" | "selected" | "setSelected" | "fetching" | "error" | "refresh"
>;
type Runtime = {
  accountId: string;
  launched: boolean;
  loginState: string;
  pageCount?: number;
  paused?: boolean;
};
const enabled = (account: Account) => !account.status || account.status === "ON";

export function AccountSelection({
  selection: s,
  locked,
  runtimes = [],
  controls,
  selectionMode = "multiple",
  showRuntime = true,
  lockedLabel,
}: {
  selection: Selection;
  locked: boolean;
  runtimes?: Runtime[];
  controls?: AccountControls;
  selectionMode?: "single" | "multiple";
  showRuntime?: boolean;
  lockedLabel?: string;
}) {
  useNotification(s.error, "error", "账号读取失败");
  const radioName = useId();
  const single = selectionMode === "single";
  const [search, setSearch] = useState("");
  const [availability, setAvailability] = useState("all");
  const [runtimeFilter, setRuntimeFilter] = useState<string[]>([]);
  const keywords = search.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const runtimeMap = new Map(runtimes.map((runtime) => [runtime.accountId, runtime]));
  const selectedIds = new Set(s.selected);
  const visible = s.accounts.filter((account) => {
    const runtime = runtimeMap.get(account.accountId);
    return (
      keywords.every((keyword) =>
        `${account.accountName} ${account.accountId} ${account.loginAccount ?? ""}`
          .toLocaleLowerCase()
          .includes(keyword),
      ) &&
      (availability === "all" || enabled(account) === (availability === "enabled")) &&
      (!runtimeFilter.length || runtimeFilter.some(status =>
        status === "idle"
          ? !runtime?.launched
          : status === "running"
            ? runtime?.launched
            : status === "paused"
              ? runtime?.paused
              : runtime?.launched && runtime.loginState === "login-required"))
    );
  });
  const runtimeColumns = !single && showRuntime;
  const hasLoginAccount = s.accounts.some((account) => account.loginAccount);
  const skeletonColumns = [
    "w-32", "w-20",
    ...(hasLoginAccount ? ["w-24"] : []),
    "h-4 w-12",
    ...(runtimeColumns ? ["w-14", "w-14", "w-6", ...(controls ? ["h-5 w-16"] : [])] : []),
  ];
  const selectableIds = [
    ...new Set(s.accounts.filter(enabled).map((account) => account.accountId)),
  ];
  const selectedCount = selectableIds.filter((id) => selectedIds.has(id)).length;
  const allSelected = selectableIds.length > 0 && selectableIds.every((id) => selectedIds.has(id));
  const disabled = (locked && (!controls || single)) || s.fetching;
  const filtered = Boolean(
    search.trim() || availability !== "all" || runtimeFilter.length,
  );
  const reset = () => {
    setSearch("");
    setAvailability("all");
    setRuntimeFilter([]);
  };
  return (
    <section
      aria-label="账号实例"
      aria-busy={s.fetching}
      className="account-grid flex min-h-0 min-w-0 flex-1 flex-col"
    >
      {locked && (!controls || single) && (
        <p className="text-xs text-muted-foreground">
          {lockedLabel ?? (single ? "停止同步后可更换账号" : "停止服务后可更换账号")}
        </p>
      )}
      <FilterToolbar label="实例筛选" className="border-b pl-2.5 pr-4 py-1.5">
        <ListFilterMenu
          label="筛选"
          groups={[
            {
              key: "availability",
              label: "账号状态",
              value: availability,
              defaultValue: "all",
              onChange: setAvailability,
              options: [
                { value: "all", label: "全部" },
                { value: "enabled", label: "启用" },
                { value: "disabled", label: "禁用" },
              ],
            },
            ...(runtimeColumns
              ? [
                  {
                    key: "runtime",
                    label: "运行状态",
                    values: runtimeFilter,
                    defaultValue: "all",
                    onValuesChange: setRuntimeFilter,
                    options: [
                      { value: "all", label: "全部" },
                      { value: "running", label: "启动" },
                      { value: "waiting", label: "待登录" },
                      { value: "paused", label: "暂停" },
                      { value: "idle", label: "未启动" },
                    ],
                  },
                ]
              : []),
          ]}
        />
        <FilterSearchField
          label="搜索实例"
          placeholder="搜索名称、ID、登录账号"
          value={search}
          onChange={setSearch}
        />
      </FilterToolbar>
      <div className="@container flex min-h-0 min-w-0 flex-1 flex-col">
        <Table aria-busy={s.fetching} aria-label="实例列表" stickyActions={runtimeColumns && !!controls}>
          <TableHeader>
            <TableRow>
              <TableHead>
                <div className="flex items-center gap-3">
                  {!single && (
                    <Checkbox
                      aria-label="全选所有启用账号"
                      title="选择或清空全部启用账号，包含筛选结果外的账号"
                      checked={allSelected}
                      indeterminate={selectedCount > 0 && !allSelected}
                      disabled={disabled || !selectableIds.length}
                      onCheckedChange={() => s.setSelected(allSelected ? [] : selectableIds)}
                    />
                  )}
                  账号名称
                </div>
              </TableHead>
              <TableHead>账号 ID</TableHead>
              {hasLoginAccount && <TableHead>登录账号</TableHead>}
              <TableHead>账号状态</TableHead>
              {runtimeColumns && (
                <>
                  <TableHead>运行状态</TableHead>
                  <TableHead>登录状态</TableHead>
                  <TableHead>页面数</TableHead>
                  {controls && <TableHead>操作</TableHead>}
                </>
              )}
            </TableRow>
          </TableHeader>
          <TableBody data-skeleton-transition>
            {s.fetching && !s.accounts.length ? (
              <ManagementTableSkeleton columns={skeletonColumns} />
            ) : !visible.length ? (
              <TableRow>
                <TableCell colSpan={skeletonColumns.length} className="p-3">
                  {s.error && !s.accounts.length ? (
                    <StateView
                      variant="error"
                      title="无法加载账号"
                      description="请检查后台连接后重试"
                      action={<Button size="sm" variant="outline" disabled={s.fetching} onClick={() => void s.refresh()}><RefreshIcon data-icon="inline-start" />重试</Button>}
                    />
                  ) : (
                    <StateView
                      variant={filtered ? "search" : "account"}
                      title={filtered ? "没有匹配的实例" : "暂无账号"}
                      description={filtered ? "调整搜索词或筛选条件后重试" : "请先在后台添加并启用账号"}
                      action={
                        filtered && (
                          <Button size="sm" variant="outline" onClick={reset}>
                            <UndoIcon data-icon="inline-start" />清除筛选
                          </Button>
                        )
                      }
                    />
                  )}
                </TableCell>
              </TableRow>
            ) : visible.map((account) => {
              const runtime = runtimeMap.get(account.accountId);
              const selected = selectedIds.has(account.accountId);
              return (
                <TableRow key={account.accountId} data-state={selected ? "selected" : undefined}>
                  <TableCell className="min-w-44 max-w-64">
                    <label className="flex min-w-0 cursor-pointer items-center gap-3 has-[:disabled]:cursor-default">
                      {single ? (
                        <input
                          type="radio"
                          name={radioName}
                          className="size-4 shrink-0 accent-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                          aria-label={`选择账号 ${account.accountName || account.accountId}`}
                          checked={selected}
                          disabled={disabled || !enabled(account)}
                          onChange={() => s.setSelected([account.accountId])}
                        />
                      ) : (
                        <Checkbox
                          className="shrink-0"
                          aria-label={`选择账号 ${account.accountName || account.accountId}`}
                          checked={selected}
                          disabled={disabled || !enabled(account)}
                          onCheckedChange={(checked) => {
                            s.setSelected((ids) =>
                              checked
                                ? [...new Set([...ids, account.accountId])]
                                : ids.filter((id) => id !== account.accountId),
                            );
                          }}
                        />
                      )}
                      <OverflowText className="font-medium">
                        {account.accountName || account.accountId}
                      </OverflowText>
                    </label>
                  </TableCell>
                  <TableCell className="max-w-44 text-muted-foreground">
                    <OverflowText>{account.accountId}</OverflowText>
                  </TableCell>
                  {hasLoginAccount && (
                    <TableCell className="max-w-44">
                      <OverflowText>{account.loginAccount || ""}</OverflowText>
                    </TableCell>
                  )}
                  <TableCell>
                    <StatusTag tone={enabled(account) ? "success" : "error"}>
                      {enabled(account) ? "已启用" : "已禁用"}
                    </StatusTag>
                  </TableCell>
                  {runtimeColumns && (
                    <>
                      <RuntimeCells runtime={runtime} />
                      {controls && (
                        <TableCell>
                          <AccountActions
                            id={account.accountId}
                            name={account.accountName || account.accountId}
                            launched={Boolean(runtime?.launched)}
                            paused={runtime?.paused}
                            controls={controls}
                            disabled={s.fetching || !enabled(account)}
                          />
                        </TableCell>
                      )}
                    </>
                  )}
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
    </section>
  );
}
