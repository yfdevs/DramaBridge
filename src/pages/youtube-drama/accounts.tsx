import { StateView } from "@/components/ui/state-view";
import { ManagementTableSkeleton } from "@/pages/shared/management-skeleton";
import { useYoutubeRuntime } from "./use-youtube-runtime";
import { useEffect, useState, type FormEvent } from "react";
import { RefreshIcon, UndoIcon, SettingsIcon } from "@/components/ui/solar-icons";
import { Link } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/notifications";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Alert, AlertTitle, AlertDescription } from "@/components/ui/alert";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import googleMark from "@/assets/google-mark.svg";
import {
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell,
} from "@/components/ui/table";
import {
  Drawer,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
  DrawerDescription,
  DrawerFooter,
} from "@/components/ui/drawer";
import { FilterSearchField, FilterToolbar } from "@/components/filter-controls";
import { ListFilterMenu } from "@/components/list-filter-menu";
import { YoutubeListPagination } from "./list-controls";
import { useYoutubePagination } from "./use-youtube-pagination";
import {
  AlertDialog,
  AlertDialogTrigger,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
  AlertDialogAction,
} from "@/components/ui/alert-dialog";
import { youtubeService, isYoutubeWeb, type YoutubeOauth } from "@/platforms/youtube-drama/service";
import { YoutubeServiceActions, YoutubeServiceRequired, YoutubePageContent } from "./shared";

export function YoutubeAccountsPage() {
  const model = useYoutubeRuntime();
  const { status, accounts, oauth, locked, run, setNotice } = model;
  const [callbackUrl, setCallbackUrl] = useState("");
  const [authorizationUrl, setAuthorizationUrl] = useState("");
  const [name, setName] = useState("");
  const [category, setCategory] = useState("api");
  const [channels, setChannels] = useState<Array<{name:string;key:string}>>([]);
  const [selectedChannels, setSelectedChannels] = useState<string[]>([]);
  const [adding, setAdding] = useState(false);
  const [creating, setCreating] = useState(false);
  const [addError, setAddError] = useState("");
  const addNameError = /^账号名称/.test(addError);
  const [editing, setEditing] = useState<string | null>(null);
  const [editedName, setEditedName] = useState("");
  const [keyword, setKeyword] = useState("");
  const [authorization, setAuthorization] = useState("all");
  const [checkingBrowser, setCheckingBrowser] = useState("");
  const [loginAccount, setLoginAccount] = useState<{ id: string; name: string } | null>(null);
  const [pendingLogin, setPendingLogin] = useState<string | null>(null);
  const [loginPhase, setLoginPhase] = useState("waiting");
  const [loginOpened, setLoginOpened] = useState(false);
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginError, setLoginError] = useState("");
  const openGoogleLogin = (accountId?: string,profileId?:string) => {
    setLoginBusy(true);
    setLoginError("");
    void run(async () => {
      const result = await youtubeService.request<{loginId:string}>("/api/browser-logins/start", accountId ? {accountId} : profileId?{profileId}:{});
      setPendingLogin(result.loginId); setLoginPhase("waiting");
      setChannels([]); setSelectedChannels([]); setCategory("browser");
    }).finally(() => setLoginBusy(false));
  };
  useEffect(() => {
    if (!pendingLogin) return;
    let disposed=false,inFlight=false;
    const poll=async()=>{
      if (inFlight || disposed) return;
      inFlight=true;
      try {
        const state=await youtubeService.request<{status:string;error?:string}>("/api/browser-logins/status",{loginId:pendingLogin});
        if (disposed) return;
        setLoginPhase(state.status);
        if(state.error)setLoginError(state.error);
        if (state.status === "ready") {
          setLoginPhase("loading-channels");
          const items=await youtubeService.request<Array<{name:string;key:string}>>("/api/browser-logins/channels",{loginId:pendingLogin});
          if (disposed) return;
          setChannels(items);setSelectedChannels(items.map(item=>item.key));
          setLoginAccount({id:pendingLogin,name:"Google 登录"});setLoginOpened(true);setPendingLogin(null);
        } else if (state.status === "failed") {
          setLoginError(state.error || "尚未完成 Google 登录");
        }
      } catch(error) {
        if (!disposed) {setLoginError(error instanceof Error?error.message:"登录状态检查失败");setPendingLogin(null);}
        await youtubeService.request("/api/browser-logins/cancel",{loginId:pendingLogin}).catch(()=>{});
      }
      finally {inFlight=false;}
    };
    void poll();const timer=window.setInterval(()=>void poll(),1500);
    return()=>{disposed=true;window.clearInterval(timer);};
  },[pendingLogin]);
  const browserAction = (action: "import" | "cancel" | "channels") => {
    if (!loginAccount || loginBusy) return;
    const id = loginAccount.id;
    setLoginBusy(true);
    setLoginError("");
    void run(async () => {
      try {
        if (action === "channels") {
          const items = await youtubeService.request<Array<{name:string;key:string}>>("/api/browser-logins/channels", {loginId:id});
          setChannels(items); setSelectedChannels(items.map(item => item.key)); return;
        }
        const result = await youtubeService.request<{ count?: number;failed?:{key:string;name:string;message:string}[] }>(
          `/api/browser-logins/${action}`,
          action === "import" ? {loginId:id,channelKeys:selectedChannels} : {loginId:id},
        );
        if (action === "import") {
          if(result.failed?.length){
            const remaining=result.failed.map(item=>item.key);
            setChannels(current=>current.filter(item=>remaining.includes(item.key)));setSelectedChannels(remaining);
            setLoginError(`已保存 ${result.count??0} 个频道；${result.failed.map(item=>`${item.name}：${item.message}`).join("；")}。可取消勾选，或切换有权限的账号后重试。`);
            return;
          }
          setNotice(`已同步 ${result.count ?? 0} 个频道，共用一个 Google 登录`);
          setLoginAccount(null);
          setLoginOpened(false);
        } else if (action === "cancel") {
          setLoginAccount(null);
          setLoginOpened(false);
        }
      } catch (error) {
        setLoginError(error instanceof Error ? error.message : "操作失败，请重试");
      }
    }).finally(() => setLoginBusy(false));
  };
  const filtered = accounts.filter(
    (account) =>
      account.name.toLocaleLowerCase().includes(keyword.trim().toLocaleLowerCase()) &&
      (account.uploadMethod ?? "api") === category &&
      (authorization === "all" || account.authorized === (authorization === "authorized")),
  );
  const list = useYoutubePagination(filtered);
  const hasFilters = Boolean(keyword.trim() || authorization !== "all");
  const disabled = locked || model.loading || !status.running || pendingLogin !== null;
  const saveName = (id: string) => {
    if (disabled || !editedName.trim()) return;
    void run(async () => {
      await youtubeService.request(`/api/accounts/${id}`, { name: editedName.trim() });
      setEditing(null);
      setNotice("账号名称已更新");
    });
  };
  const checkBrowser=(id:string)=>{
    setCheckingBrowser(id);
    void run(async()=>{await youtubeService.request(`/api/accounts/${id}/browser/check`,{});setNotice("已核对频道及登录状态");}).finally(()=>setCheckingBrowser(""));
  };
  const add = (event: FormEvent) => {
    event.preventDefault();
    if (disabled || creating || !name.trim()) return;
    setCreating(true);
    setAddError("");
    void run(async () => {
      try {
        await youtubeService.request("/api/accounts", { name: name.trim(), uploadMethod:"api" });
        setName("");
        setAdding(false);
        setNotice("账号已添加");
      } catch (error) {
        setAddError(error instanceof Error ? error.message : "添加失败，请重试");
      }
    }).finally(() => setCreating(false));
  };
  const accountActions = (
    <>
      <Tooltip>
      <TooltipTrigger render={<Button
        size="icon-sm"
        variant="outline"
        aria-label="登录 Google"
        disabled={disabled}
        onClick={() => openGoogleLogin()}
      />}>
        <img src={googleMark} alt="" aria-hidden="true" className="size-4" />
      </TooltipTrigger>
      <TooltipContent side="bottom" sideOffset={8}>登录 Google，批量同步频道</TooltipContent>
      </Tooltip>
      <Button
        size="sm"
        disabled={disabled}
        onClick={() => {
          if (category === "browser") { openGoogleLogin(); return; }
          setName("");
          setAddError("");
          toast.dismiss(undefined, { immediate: true });
          setAdding(true);
        }}
      >
        {category === "browser" ? model.browserLogins.length?"同步频道":"登录 Google" : "添加 API 账号"}
      </Button>
    </>
  );
  return (
    <main
      aria-label="YouTube 账号管理"
      className="youtube-theme youtube-list-page flex min-h-0 min-w-0 flex-1 flex-col bg-background"
    >
      <YoutubeServiceActions model={model} title="YouTube 账号管理">
        {!isYoutubeWeb && category === "api" && (
          <Tooltip>
            <TooltipTrigger render={<Button nativeButton={false} render={<Link to="/youtube-drama/config" />} size="icon-sm" variant="ghost" aria-label="Google 凭据" />}>
              <SettingsIcon />
            </TooltipTrigger>
            <TooltipContent>配置 Google 凭据</TooltipContent>
          </Tooltip>
        )}
        {!isYoutubeWeb && accountActions}
      </YoutubeServiceActions>
      <YoutubePageContent variant="accounts">
        {(accounts.length > 0 || hasFilters) && <YoutubeServiceRequired model={model} />}
        {pendingLogin && <Alert variant={loginPhase==="failed"?"destructive":"default"} role={loginPhase==="failed"?"alert":"status"} className="p-4">
          <AlertTitle>{loginPhase === "loading-channels" ? "正在读取频道" : loginPhase === "verifying" ? "正在验证登录" : loginPhase === "failed" ? "需要确认账号或频道" : "等待浏览器登录"}</AlertTitle>
          <AlertDescription className="mt-1 max-w-prose break-words">
            {loginPhase==="failed" ? loginError||"请在浏览器中选择频道后重试。" : loginPhase==="waiting" ? "在浏览器中登录 Google 并选择频道，然后继续。" : "请稍候，验证完成后将显示可同步的频道。"}
          </AlertDescription>
          <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" disabled={locked||loginPhase==="verifying"||loginPhase==="loading-channels"} onClick={()=>void run(async()=>{
            setLoginError("");setLoginPhase("verifying");
            try{await youtubeService.request("/api/browser-logins/confirm",{loginId:pendingLogin});}
            catch(error){setLoginPhase("waiting");setLoginError(error instanceof Error?error.message:"确认失败，请手动关闭专用浏览器窗口后重试");}
          })}>{loginPhase==="verifying"||loginPhase==="loading-channels"?"处理中…":loginPhase==="failed"?"重试验证":"已登录，继续"}</Button>
          <Button size="sm" variant="ghost" onClick={()=>void run(async()=>{
            await youtubeService.request("/api/browser-logins/cancel",{loginId:pendingLogin});setPendingLogin(null);
          })}>取消登录</Button>
          <span className="text-xs text-muted-foreground">登录资料已保留</span>
          </div>
        </Alert>}
        {!pendingLogin && !loginAccount && loginError && <Alert variant="destructive"><AlertTitle>操作未完成</AlertTitle><AlertDescription className="break-words">{loginError}</AlertDescription></Alert>}
        {oauth?.status === "pending" && (
          <div
            role="status"
            className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-muted/50 p-3 text-xs"
          >
            <span className="min-w-0 break-words">{oauth.message || "等待 Google 授权"}</span>
            {oauth.status === "pending" && (
              <Button
                size="sm"
                variant="ghost"
                disabled={disabled}
                onClick={() => void run(() => youtubeService.request("/api/oauth/cancel", {}))}
              >
                结束当前授权
              </Button>
            )}
          </div>
        )}
        {isYoutubeWeb && oauth?.status === "pending" && (
          <section
            aria-label="完成 Google 授权"
            className="grid min-w-0 gap-3 rounded-lg border p-4"
          >
            <h3 className="text-sm font-semibold">完成视频上传授权</h3>
            <p className="text-xs leading-5 text-muted-foreground">
              若跳转页面无法打开，请粘贴地址栏的完整地址
            </p>
            {authorizationUrl && (
              <a
                href={authorizationUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="text-xs underline underline-offset-4"
              >
                打开 Google 授权
              </a>
            )}
            <label className="grid gap-2 text-sm font-medium">
              授权回调地址
              <Input
                className="h-7 rounded-md"
                aria-label="授权回调地址"
                value={callbackUrl}
                onChange={(event) => setCallbackUrl(event.target.value)}
                placeholder="粘贴授权后的完整地址"
              />
            </label>
            <Button
              size="sm"
              className="w-fit"
              disabled={disabled || !callbackUrl.trim()}
              onClick={() =>
                void run(async () => {
                  await youtubeService.request("/api/oauth/complete", { callbackUrl });
                  setCallbackUrl("");
                  setNotice("授权已保存");
                })
              }
            >
              提交授权
            </Button>
          </section>
        )}
        <section aria-label="YouTube 账号列表" aria-busy={model.loading} className="youtube-list flex min-h-0 min-w-0 flex-1 flex-col">
          <FilterToolbar label="账号筛选" className="shrink-0 border-b px-4 py-1.5">
            <FilterSearchField
              label="搜索账号"
              placeholder="搜索账号名称"
              value={keyword}
              onChange={(value) => {
                setKeyword(value);
                list.reset();
              }}
            />
            <ListFilterMenu
              label="筛选账号"
              groups={[
                {
                  key: "category",
                  label: "账号类型",
                  value: category,
                  defaultValue: "api",
                  onChange: value => { setCategory(value); list.reset(); },
                  options: [
                    { value: "api", label: "API" },
                    { value: "browser", label: "浏览器" },
                  ],
                },
                {
                  key: "authorization",
                  label: "上传授权",
                  value: authorization,
                  defaultValue: "all",
                  onChange: (value) => {
                    setAuthorization(value);
                    list.reset();
                  },
                  options: [
                    { value: "all", label: "全部" },
                    { value: "authorized", label: "授权" },
                    { value: "unauthorized", label: "未授权" },
                  ],
                },
              ]}
            />
            {isYoutubeWeb && accountActions}
            <YoutubeListPagination list={list} />
          </FilterToolbar>
          {category==="browser"&&model.browserLogins.length>0&&<div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-4 py-2">
            <Badge variant="secondary">当前 Google 登录</Badge>
            <span className="break-all text-sm">{model.browserLogins[0]?.googleAccount||`Google 登录 ${model.browserLogins[0]?.profileId.slice(0,8)}`}</span>
            <span className="text-xs text-muted-foreground">所有频道共用此登录</span>
          </div>}
          <Table key={category + list.page} containerRef={list.containerRef} aria-label="YouTube 账号列表" aria-busy={model.loading} stickyActions className={category === "browser" ? "min-w-[900px] table-fixed" : "min-w-[720px] table-fixed"}>
            <TableHeader>
              <TableRow>
                <TableHead>{category === "browser" ? "频道名称" : "账号名称"}</TableHead>
                {category === "browser" && <TableHead className="w-[22%]">Google 账号</TableHead>}
                <TableHead className="w-28">{category==="browser"?"同步状态":"上传授权"}</TableHead>
                <TableHead className="w-[22%]">{category === "browser" ? "频道标识" : "频道"}</TableHead>
                <TableHead className={category === "browser" ? "w-52" : "w-72"}>操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody data-skeleton-transition>
              {model.loading && !list.items.length ? (
                <ManagementTableSkeleton
                  columns={["w-3/5 max-w-32", ...(category === "browser" ? ["w-24"] : []), "h-4 w-16 rounded-full", "h-4 w-16 rounded-full", "h-5 w-20"]}
                />
              ) : !filtered.length && (
                <TableRow>
                  <TableCell colSpan={category === "browser" ? 5 : 4} className="p-3">
                    {model.listErrors.accounts && !accounts.length ? (
                      <StateView variant="error" title="账号列表加载失败" description="请检查服务连接后重试"
                        action={<Button size="sm" variant="outline" disabled={locked} onClick={() => void run(model.refresh, { refresh: false })}><RefreshIcon data-icon="inline-start" />重试</Button>} />
                    ) : hasFilters ? (
                      <StateView variant="search" title="无匹配账号" description="试试其他名称或授权状态"
                        action={<Button size="sm" variant="outline" onClick={() => { setKeyword(""); setAuthorization("all"); list.reset(); }}><UndoIcon data-icon="inline-start" />清除筛选</Button>} />
                    ) : !status.running ? (
                      <StateView variant="offline" title="YouTube 服务未启动"
                        description={isYoutubeWeb ? "请在桌面端启动服务" : "启动服务后即可管理账号"}
                        action={!isYoutubeWeb && <Button size="sm" variant="outline" nativeButton={false} render={<Link to="/youtube-drama/config" />}>配置环境</Button>} />
                    ) : (
                      <StateView variant="account" title={category === "browser" ? "暂无频道" : "暂无 API 账号"}
                        description={category === "browser" ? "登录 Google 后同步可管理的频道" : "添加账号并完成授权后即可上传视频"} />
                    )}
                  </TableCell>
                </TableRow>
              )}
              {list.items.map((account) => (
                <TableRow key={account.id}>
                  <TableCell>
                    {editing === account.id ? (
                      <div className="flex flex-wrap items-center gap-2">
                        <Input
                          aria-label="修改账号名称"
                          autoFocus
                          value={editedName}
                          maxLength={60}
                          onChange={(e) => setEditedName(e.target.value)}
                          onKeyDown={(event) => {
                            if (event.nativeEvent.isComposing) return;
                            if (event.key === "Enter") {
                              event.preventDefault();
                              saveName(account.id);
                            } else if (event.key === "Escape") setEditing(null);
                          }}
                          className="h-7 max-w-72 rounded-md"
                        />
                        <Button
                          size="sm"
                          disabled={disabled || !editedName.trim()}
                          onClick={() => saveName(account.id)}
                        >
                          保存名称
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
                          取消
                        </Button>
                      </div>
                    ) : (
                      <span
                        title={account.name}
                        className="block truncate font-medium"
                      >
                        {account.uploadMethod==="browser"?account.name.replace(/\s*[(（]\s*[)）]\s*$/u,""):account.name}
                      </span>
                    )}
                  </TableCell>
                  {category === "browser" && <TableCell className="truncate text-muted-foreground" title={account.browser?.googleAccount}>
                    {account.browser?.googleAccount || "—"}
                  </TableCell>}
                  <TableCell>
                    <Badge variant="secondary" className={account.authorized ? "bg-[var(--youtube-success-bg)] text-[var(--youtube-success-text)]" : "text-muted-foreground"}>
                      {account.uploadMethod === "browser"
                        ? account.authorized ? "已同步" : "待登录"
                        : account.authorized ? "已授权" : "未授权"}
                    </Badge>
                  </TableCell>
                  <TableCell>
                    {account.uploadMethod !== "browser" ? <span className="text-xs text-muted-foreground">Google API 授权频道</span> : (
                    <span className="block truncate text-xs text-muted-foreground" title={account.browser?.channelKey||account.browser?.channelId}>
                      {account.browser?.channelKey||account.browser?.channelId||"待识别"}
                    </span>
                    )}
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-wrap items-center gap-1">
                      {account.uploadMethod !== "browser" && <>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={disabled}
                          onClick={() =>
                            void run(async () => {
                              const result = await youtubeService.request<{ url: string }>(
                                "/api/oauth/start",
                                { accountId: account.id },
                              );
                              setAuthorizationUrl(result.url);
                              setCallbackUrl("");
                              setNotice("请在浏览器完成 Google 授权");
                            })
                          }
                        >
                          {account.authorized ? "重新授权" : "授权"}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={disabled || !account.authorized}
                          onClick={() =>
                            void run(async () => {
                              const result = await youtubeService.request<YoutubeOauth>(
                                "/api/oauth/test",
                                {
                                  accountId: account.id,
                                },
                              );
                              if (result.status !== "valid")
                                throw new Error(result.message ?? "授权检查未通过");
                              setNotice(result.message ?? "授权有效");
                            })
                          }
                        >
                          检查
                        </Button>
                      </>}
                      {account.uploadMethod==="browser"&&<Button size="sm" variant="ghost"
                        disabled={disabled||account.browser?.busy||!account.browser?.saved||Boolean(checkingBrowser)}
                        onClick={()=>checkBrowser(account.id)}>{checkingBrowser===account.id?"检查中…":"检查"}</Button>}
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={disabled}
                        onClick={() => {
                          setEditing(account.id);
                          setEditedName(account.name);
                        }}
                      >
                        重命名
                      </Button>
                      <AlertDialog>
                        <AlertDialogTrigger
                          render={
                            <Button
                              size="sm"
                              variant="ghost"
                              className="text-destructive"
                              disabled={disabled}
                            />
                          }
                        >
                          删除
                        </AlertDialogTrigger>
                        <AlertDialogContent className="youtube-theme">
                          <AlertDialogHeader>
                            <AlertDialogTitle>删除账号“{account.name}”？</AlertDialogTitle>
                            <AlertDialogDescription>
                              将移除账号及本地授权。有未完成任务时无法删除
                            </AlertDialogDescription>
                          </AlertDialogHeader>
                          <AlertDialogFooter>
                            <AlertDialogCancel>取消</AlertDialogCancel>
                            <AlertDialogAction
                              onClick={() =>
                                void run(async () => {
                                  await youtubeService.request(
                                    `/api/accounts/${account.id}/delete`,
                                    {},
                                  );
                                  setNotice("账号已删除");
                                })
                              }
                            >
                              删除账号
                            </AlertDialogAction>
                          </AlertDialogFooter>
                        </AlertDialogContent>
                      </AlertDialog>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </section>
      </YoutubePageContent>
      <Drawer
        swipeDirection="right"
        open={adding}
        onOpenChange={(open) => {
          if (!creating) {
            setAdding(open);
            if (!open) {
              setName("");
              setAddError("");
            }
          }
        }}
      >
        <DrawerContent className="youtube-theme duration-250 ease-out data-[swipe-axis=x]:[--drawer-content-width:100%] data-[swipe-axis=x]:sm:[--drawer-content-width:28rem]">
          <DrawerHeader className="px-6 pt-6 pb-5">
            <DrawerTitle>添加 API 账号</DrawerTitle>
          </DrawerHeader>
          <form onSubmit={add} className="flex min-h-0 flex-1 flex-col" aria-busy={creating}>
            <div className="flex-1 space-y-3 overflow-y-auto px-6">
              <label htmlFor="youtube-account-name" className="block text-sm font-medium">
                账号名称
              </label>
              <Input
                id="youtube-account-name"
                autoFocus
                required
                maxLength={60}
                value={name}
                disabled={creating}
                onChange={(event) => {
                  setName(event.target.value);
                  setAddError("");
                }}
                placeholder="输入账号名称"
                aria-invalid={addNameError}
                aria-describedby={addNameError ? "youtube-account-error" : undefined}
              />
              {addError && addNameError && (
                <p id="youtube-account-error" role="alert" className="text-xs text-destructive">
                  {addError}
                </p>
              )}
              {addError && !addNameError && <Alert variant="destructive" role="alert">
                <AlertTitle>账号未能添加</AlertTitle>
                <AlertDescription className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{addError}</AlertDescription>
              </Alert>}
            </div>
            <DrawerFooter className="flex-row justify-end border-t px-6 py-4">
              <Button
                type="button"
                variant="ghost"
                disabled={creating}
                onClick={() => {
                  setAdding(false);
                  setName("");
                  setAddError("");
                }}
              >
                取消
              </Button>
              <Button type="submit" disabled={disabled || creating || !name.trim()}>
                {creating ? "添加中…" : "添加账号"}
              </Button>
            </DrawerFooter>
          </form>
        </DrawerContent>
      </Drawer>
      <Drawer
        swipeDirection="right"
        open={Boolean(loginAccount)}
        onOpenChange={(open) => {
          if (!open && !loginBusy) browserAction("cancel");
        }}
      >
        <DrawerContent className="youtube-theme overflow-hidden data-[swipe-axis=x]:[--drawer-content-width:100%] data-[swipe-axis=x]:sm:[--drawer-content-width:36rem]">
          <DrawerHeader className="gap-2 px-6 pt-5 pb-4">
            <DrawerTitle>同步 Google 频道</DrawerTitle>
            <DrawerDescription>
              登录一次 Google，即可批量添加其管理的 YouTube 频道。
            </DrawerDescription>
          </DrawerHeader>
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 pb-5">
            <p className="text-sm leading-6 text-muted-foreground">
              YouTube 登录已确认。请选择要维护的频道，已有频道会更新登录，不会重复创建。
            </p>
            {loginOpened && (
              <div className="space-y-3">
                <Button variant="outline" disabled={loginBusy} onClick={() => browserAction("channels")}>读取频道</Button>
                {channels.length > 0 && <fieldset disabled={loginBusy} className="space-y-2">
                  <legend className="mb-2 text-sm font-medium">选择频道（{selectedChannels.length}/{channels.length}）</legend>
                  <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={selectedChannels.length === channels.length}
                    onChange={event => setSelectedChannels(event.target.checked ? channels.map(channel => channel.key) : [])} />全选频道</label>
                  <div className="max-h-80 overflow-y-auto rounded-md border p-3 space-y-3">
                    {channels.map(channel => <label key={channel.key} className="flex items-center gap-2 text-sm">
                      <input type="checkbox" checked={selectedChannels.includes(channel.key)} onChange={event => setSelectedChannels(current => event.target.checked ? [...current,channel.key] : current.filter(key => key !== channel.key))} />
                      <span>{channel.name.replace(/(?:\s*[(（]\s*[)）])+\s*$/u,"").trim()}</span><span className="ml-auto text-xs text-muted-foreground">{channel.key}</span>
                    </label>)}
                  </div>
                </fieldset>}
              </div>
            )}
            {loginError && (
              <p role="alert" className="break-words text-sm text-destructive">
                {loginError}
              </p>
            )}
            <p className="text-xs leading-5 text-muted-foreground">
              浏览器上传无需 API 授权。遇到登录验证时，请在浏览器内完成。
            </p>
          </div>
          <DrawerFooter className="flex-row justify-end gap-2 border-t px-6 py-4">
            <Button variant="ghost" disabled={loginBusy} onClick={() => browserAction("cancel")}>
              取消
            </Button>
            <Button
              disabled={disabled || loginBusy || !loginOpened || !selectedChannels.length}
              onClick={() => browserAction("import")}
            >
              {loginBusy ? "处理中…" : `保存所选频道${selectedChannels.length ? `（${selectedChannels.length}）` : ""}`}
            </Button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>
    </main>
  );
}
