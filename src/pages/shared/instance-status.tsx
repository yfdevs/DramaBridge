import { ManagementTableSkeleton } from "@/pages/shared/management-skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { OverflowText } from "@/components/ui/overflow-text";
import { Badge } from "@/components/ui/badge";
import { StateView } from "@/components/ui/state-view";
import { AccountActions, type AccountControls } from "./account-actions";

export function RuntimeCells({
  runtime,
}: {
  runtime?: { launched: boolean; paused?: boolean; loginState?: string; pageCount?: number };
}) {
  const state = !runtime?.launched ? "idle" : runtime.paused ? "paused" : "ready";
  const login = runtime?.launched ? runtime.loginState : undefined;
  return (
    <>
      <TableCell>
        <Badge
          variant="secondary"
          data-state={state}
          className="instance-status text-xs font-normal"
        >
          {state === "idle" ? "未启动" : state === "paused" ? "已暂停领取" : "运行中"}
        </Badge>
      </TableCell>
      <TableCell
        className={
          login === "login-required"
            ? "text-amber-600 dark:text-amber-400"
            : "text-muted-foreground"
        }
      >
        {login === "logged-in"
          ? "已登录"
          : login === "login-required"
            ? "等待登录"
            : runtime?.launched
              ? "未知"
              : "—"}
      </TableCell>
      <TableCell className="tabular-nums">
        {runtime?.launched ? (runtime.pageCount ?? "—") : "—"}
      </TableCell>
    </>
  );
}

export function SingleInstance({
  loading,
  running,
  loginState,
  name = "默认实例",
}: {
  loading: boolean;
  running: boolean;
  loginState?: string;
  name?: string;
}) {
  return (
    <section aria-label="浏览器实例" className="flex min-h-0 flex-1 flex-col">
      <Table aria-label="浏览器实例" aria-busy={loading}>
        <TableHeader>
          <TableRow>
            <TableHead>实例名称</TableHead>
            <TableHead>运行状态</TableHead>
            <TableHead>登录状态</TableHead>
            <TableHead>页面数</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody data-skeleton-transition>
          {loading ? (
            <ManagementTableSkeleton columns={["w-24", "w-14", "w-14", "w-6"]} />
          ) : (
            <TableRow>
              <TableCell>{name}</TableCell>
              <RuntimeCells runtime={{ launched: running, loginState }} />
            </TableRow>
          )}
        </TableBody>
      </Table>
      {running && loginState === "login-required" && (
        <p className="px-4 py-2 text-xs text-muted-foreground">请在已打开的浏览器中完成登录</p>
      )}
    </section>
  );
}

export function RuntimeInstances({
  loading,
  instances,
  running,
  controls,
}: {
  instances: Array<{
    id: string;
    name: string;
    launched: boolean;
    loginState: string;
    pageCount?: number;
    paused?: boolean;
  }>;
  loading: boolean;
  running: boolean;
  controls?: AccountControls;
}) {
  return (
    <section aria-label="浏览器实例" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <p className="px-4 py-2 text-xs text-muted-foreground">
        共 {instances.length} 个实例，运行中{" "}
        {instances.filter((instance) => instance.launched).length} 个
      </p>
      <Table aria-busy={loading} stickyActions={!!controls} aria-label="实例列表">
        <TableHeader>
          <TableRow>
            <TableHead>账号名称</TableHead>
            <TableHead>账号 ID</TableHead>
            <TableHead>运行状态</TableHead>
            <TableHead>登录状态</TableHead>
            <TableHead>页面数</TableHead>
            {controls && <TableHead>操作</TableHead>}
          </TableRow>
        </TableHeader>
        <TableBody data-skeleton-transition>
          {loading ? (
            <ManagementTableSkeleton columns={["w-24", "w-20", "w-14", "w-14", "w-6", ...(controls ? ["h-5 w-16"] : [])]} />
          ) : !instances.length ? (
            <TableRow>
              <TableCell colSpan={controls ? 6 : 5} className="p-3">
                <StateView
                  variant={running ? "account" : "offline"}
                  title={running ? "暂无可用实例" : "服务未启动"}
                  description={running ? "请检查后台账号配置" : "启动服务后，可在这里查看账号实例"}
                />
              </TableCell>
            </TableRow>
          ) : instances.map((instance) => (
            <TableRow key={instance.id}>
              <TableCell className="max-w-60">
                <OverflowText>{instance.name || instance.id}</OverflowText>
              </TableCell>
              <TableCell className="max-w-44">
                <OverflowText>{instance.id}</OverflowText>
              </TableCell>
              <RuntimeCells runtime={instance} />
              {controls && (
                <TableCell>
                  <AccountActions {...instance} controls={controls} />
                </TableCell>
              )}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </section>
  );
}
