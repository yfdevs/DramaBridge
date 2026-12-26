import { McpIcon } from "@/components/mcp-icon";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
import {
  CopyIcon,
  CheckIcon,
  SettingsIcon,
  CircleAlertIcon,
  RefreshIcon,
  ChevronLeftIcon,
  InfoIcon,
  TerminalIcon,
  GlobeIcon,
  BrowserIcon,
} from "@/components/ui/solar-icons";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/notifications";
import { useWorkspacePageActive } from "@/components/workspace-toolbar";
import { returnRouteFromLocationState, routePath } from "@/config/navigation";
import { getMcpStatus } from "@/platforms/app-runtime/service";

function CopyButton({
  text,
  label,
  iconOnly = false,
  onCopy,
}: {
  text: string;
  label: string;
  iconOnly?: boolean;
  onCopy?: () => void;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      onCopy?.();
      setCopied(true);
    } catch {
      toast.error("复制失败，请手动选择内容复制");
    }
  }
  return (
    <Button
      size={iconOnly ? "icon-sm" : "sm"}
      variant={iconOnly ? "ghost" : "outline"}
      className={iconOnly ? "shrink-0" : "ml-auto min-w-22 shrink-0"}
      aria-label={label}
      onClick={() => void copy()}
    >
      {copied ? (
        <CheckIcon className="motion-safe:animate-in motion-safe:zoom-in-75" />
      ) : (
        <CopyIcon />
      )}
      <span aria-live="polite" className={iconOnly ? "sr-only" : undefined}>
        {copied ? "已复制" : label}
      </span>
    </Button>
  );
}

export function McpPage() {
  const active = useWorkspacePageActive();
  const location = useLocation();
  const navigate = useNavigate();
  const [status, setStatus] = useState<Awaited<ReturnType<typeof getMcpStatus>>>();
  const [revision, refresh] = useState(0);

  useEffect(() => {
    if (!active) return;
    let disposed = false;
    async function load() {
      try {
        const next = await getMcpStatus();
        if (!disposed) setStatus(next);
      } catch (error) {
        if (!disposed) setStatus({ urls: [], error: String(error) });
      }
    }
    void load();
    return () => {
      disposed = true;
    };
  }, [active, revision]);

  const [selected, select] = useState("");
  const urls = status?.urls ?? [];
  const url = urls.includes(selected) ? selected : urls[0];
  const config = `[mcp_servers.dramabridge]\nurl = "${url}"`;
  const prompt = "请用 DramaBridge 列出正在运行的平台。";
  const downloadPrompt = "请用 DramaBridge 下载《剧名》的剧集和素材，自动识别集数，完成后告诉我保存位置。链接：[百度网盘链接] 提取码：[提取码]";
  return (
    <div className="min-h-0 flex-1 overflow-y-auto bg-background text-sm @container">
      <div className="mx-auto max-w-[740px] px-5 py-6 @xl:px-10">
        <Button
          variant="ghost"
          size="sm"
          className="-ml-2 mb-5 text-muted-foreground"
          onClick={() => navigate(routePath(returnRouteFromLocationState(location.state)))}
        >
          <ChevronLeftIcon />
          返回
        </Button>
        <header className="flex items-center gap-3 border-b pb-6">
          <McpIcon className="size-10 shrink-0 rounded-xl border bg-background p-1.5 shadow-xs" />
          <div>
            <div className="flex items-center gap-3">
              <h1 className="text-xl font-semibold">MCP 服务</h1>
              <span
                role="status"
                className="flex items-center gap-1.5 text-xs text-muted-foreground"
              >
                <span
                  className={`size-1.5 rounded-full ${!status ? "bg-muted-foreground" : status.error ? "bg-destructive" : "bg-emerald-500"}`}
                />
                {!status ? "正在检查" : status.error ? "不可用" : "运行中"}
              </span>
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              Streamable HTTP · 随 DramaBridge 自动启动
            </p>
          </div>
        </header>
        <section className="space-y-3 py-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-semibold">连接地址</h2>
            <Button
              variant="ghost"
              size="sm"
              className="text-muted-foreground"
              onClick={() => refresh((n) => n + 1)}
            >
              <RefreshIcon />
              刷新地址
            </Button>
          </div>
          {status?.error && (
            <p role="alert" className="break-all text-destructive">
              {status.error.includes("EADDRINUSE")
                ? "端口 18440 已被占用，请释放端口后重启应用。"
                : status.error}
            </p>
          )}
          {url && (
            <div className="divide-y overflow-hidden rounded-lg border">
              {urls.map((item, i) => (
                <div
                  key={item}
                  className={`flex items-center gap-2 px-3 py-2 ${url === item ? "bg-muted/50" : ""}`}
                >
                  <label className="flex min-w-0 flex-1 cursor-pointer flex-wrap items-center gap-x-3 gap-y-1 py-1">
                    <input
                      type="radio"
                      name="mcp-address"
                      className="size-3.5 accent-foreground"
                      checked={item === url}
                      onChange={() => select(item)}
                    />
                    <span className="flex w-20 items-center gap-2 text-xs">
                      {i ? <GlobeIcon className="size-4" /> : <BrowserIcon className="size-4" />}
                      {i ? "局域网" : "本机"}
                    </span>
                    <code className="select-text break-all text-xs">{item}</code>
                  </label>
                  <CopyButton
                    text={item}
                    label={`复制地址 ${item}`}
                    iconOnly
                    onCopy={() => select(item)}
                  />
                </div>
              ))}
            </div>
          )}
          {urls.length === 1 && <p className="text-xs">未检测到局域网地址，请连接网络后刷新。</p>}
          <p className="flex gap-2 text-xs leading-5 text-muted-foreground">
            <InfoIcon className="mt-0.5 size-4 shrink-0" />
            本机和局域网可使用全部工具，无需验证。任何能连接此服务的设备都能增删采集账号、打开登录窗口、控制下载、上传和替换剧集。请仅在可信网络中使用。
          </p>
        </section>
        <Accordion multiple defaultValue={["setup"]} className="border-y">
          <AccordionItem value="setup">
            <AccordionTrigger className="items-center py-4 font-semibold">
              <span className="flex items-center gap-2.5">
                <SettingsIcon className="size-4 text-muted-foreground" />
                安装与连接
              </span>
            </AccordionTrigger>
            <AccordionContent keepMounted className="h-auto pb-5">
              <Tabs defaultValue="codex" className="items-stretch gap-4">
                <TabsList aria-label="配置方式" className="border bg-muted/40">
                  <TabsTrigger value="codex">Codex</TabsTrigger>
                  <TabsTrigger value="manual">手动添加</TabsTrigger>
                </TabsList>
                <TabsContent value="manual">
                  <ol className="list-decimal space-y-2 pl-5 text-[13px] leading-6 marker:text-muted-foreground">
                    <li>
                      在 AI 客户端的 MCP 设置中添加服务器，名称填 <strong>DramaBridge</strong>。
                    </li>
                    <li>
                      选择 <strong>Streamable HTTP</strong>
                      ，复制并粘贴上方地址。其他电脑请用局域网地址。
                    </li>
                    <li>身份验证选“无”，保存并连接。</li>
                  </ol>
                </TabsContent>
                <TabsContent value="codex" className="space-y-3">
                  <p className="text-[13px] leading-6">
                    将下面的配置添加到 <code className="select-text">~/.codex/config.toml</code>
                    ，保存后重启 Codex。
                  </p>
                  {url ? (
                    <div className="overflow-hidden rounded-lg border">
                      <div className="flex items-center gap-2 border-b bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                        <TerminalIcon className="size-4" />
                        config.toml
                        <CopyButton key={url} text={config} label="复制配置" />
                      </div>
                      <pre className="select-text whitespace-pre-wrap break-all p-4 text-[13px] leading-6">
                        <span className="text-blue-700 dark:text-blue-300">
                          [mcp_servers.dramabridge]
                        </span>
                        {"\n"}url ={" "}
                        <span className="text-emerald-700 dark:text-emerald-300">
                          {'"' + url + '"'}
                        </span>
                      </pre>
                    </div>
                  ) : (
                    <p>服务启动后即可生成配置。</p>
                  )}
                </TabsContent>
              </Tabs>
            </AccordionContent>
          </AccordionItem>
        </Accordion>
        <section className="space-y-3 border-b pb-5">
          <h2 className="flex items-center gap-2.5 pt-4 font-semibold">
            <TerminalIcon className="size-4 text-muted-foreground" />
            测试连接
          </h2>
          <div className="flex flex-wrap items-center gap-2 rounded-lg border px-3 py-2">
            <TerminalIcon className="size-4 text-muted-foreground" />
            <span className="select-text text-[13px]">{prompt}</span>
            <CopyButton text={prompt} label="复制指令" />
          </div>
          <p className="text-xs leading-5 text-muted-foreground">
            发送给 AI 后，工具 <code className="text-foreground">list_platforms</code>{" "}
            会返回平台运行状态，支持按状态筛选。本机和局域网都可以管理采集账号，例如“列出抖音采集账号，检查哪些需要重新登录”。支持添加、编辑、删除账号和打开登录窗口。
          </p>
        </section>
        <section className="space-y-3 border-b pb-5">
          <h2 className="pt-4 font-semibold">远程排查错误与清理日志</h2>
          <p className="text-[13px] leading-6 text-muted-foreground">
            仅在可信局域网内分享上方地址。请核对弹窗中的请求方 IP，确认后才会返回本机的错误摘要。摘要可能包含业务信息。
          </p>
          <div className="flex items-center justify-between gap-2 rounded-lg border px-3 py-2">
            <span className="select-text text-[13px]">查询软件和所有平台最近的 30 条错误，按原因分组，给出修复建议。</span>
            <CopyButton text="调用 diagnostic_errors 查询软件和所有平台最近的 30 条错误，按原因分组，给出修复建议。" label="复制诊断指令" />
          </div>
          <p className="text-xs leading-5 text-muted-foreground">
            也可以说“预览微信视频号只保留今天日志能清理多少”。确认清理后，本机还会弹窗核对数量，历史日志移入回收站，账号和素材保留。
          </p>
        </section>
        <section className="space-y-3 border-b pb-5">
          <h2 className="pt-4 font-semibold">用 AI 下载百度网盘资源（本机和局域网）</h2>
          <p className="text-[13px] leading-6 text-muted-foreground">
            在运行 DramaBridge 的电脑上登录百度网盘并设置素材目录，文件会保存在这台电脑上。其他设备用上方局域网地址连接后，把下面的指令和真实分享链接、提取码一起发给 AI。
          </p>
          <div className="flex items-center justify-between gap-2 rounded-lg border px-3 py-2">
            <span className="select-text text-[13px]">{downloadPrompt}</span>
            <CopyButton text={downloadPrompt} label="复制下载指令" />
          </div>
          <p className="text-xs leading-5 text-muted-foreground">
            可指定只下载剧集视频，或同时下载配套素材。AI 可以列出下载任务、查询进度、暂停、继续或重试。
          </p>
        </section>
        <section className="pb-5">
          <h2 className="flex items-center gap-2.5 py-4 font-semibold">
            <CircleAlertIcon className="size-4 text-muted-foreground" />
            局域网连接失败？
          </h2>
          <p className="text-[13px] leading-6 text-muted-foreground">
            确认两台电脑在同一网段，并检查专用网络防火墙是否允许 TCP 端口 18440。
          </p>
        </section>
      </div>
    </div>
  );
}
