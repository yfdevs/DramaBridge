import { isEpisodeMode } from "./task-modes";
import { useYoutubeRuntime } from "./use-youtube-runtime";
import { useEffect, useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Accordion,
  AccordionItem,
  AccordionTrigger,
  AccordionContent,
} from "@/components/ui/accordion";
import { youtubeService, isYoutubeWeb } from "@/platforms/youtube-drama/service";
import {
  YoutubePageContent,
  YoutubeServiceActions,
  YoutubeEnvironmentWarning,
  YoutubeSelect,
  YoutubeServiceRequired,
} from "./shared";
import { toast } from "@/components/ui/notifications";
import { useWorkspacePageActive } from "@/components/workspace-toolbar";
export function YoutubeCreateTaskPage({
  embedded = false,
  onCancel,
  onCreated,
  onBusyChange,
}: {
  embedded?: boolean;
  onCancel?: () => void;
  onCreated?: () => void;
  onBusyChange?: (busy: boolean) => void;
} = {}) {
  const model = useYoutubeRuntime();
  const { status, environment, accounts, locked, run } = model;
  const navigate = useNavigate();
  const [accountId, setAccountId] = useState("default");
  const [uploadMethod, setUploadMethod] = useState("api");
  const uploadAccounts = accounts.filter(account => (account.uploadMethod ?? "api") === uploadMethod);
  useEffect(() => {
    if (
      accounts.length &&
      !accounts.some((account) => account.id === accountId && account.authorized && (account.uploadMethod ?? "api") === uploadMethod)
    )
      setAccountId(accounts.find((account) => account.authorized && (account.uploadMethod ?? "api") === uploadMethod)?.id ?? "");
  }, [accounts, accountId, uploadMethod]);
  const [name, setName] = useState("");
  const [share, setShare] = useState("");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [tags, setTags] = useState("");
  const [privacy, setPrivacy] = useState("private");
  const [mode, setMode] = useState("merge");
  const muted = mode === "mute" || mode === "episodes_mute";
  const [compress, setCompress] = useState(false);
  const [rightsManagement, setRightsManagement] = useState(false);
  const transferOnly = uploadMethod === "browser" && !rightsManagement;
  const [contentIdMatching, setContentIdMatching] = useState(false);
  const active = useWorkspacePageActive();
  useEffect(() => {
    if (!active) {
      setRightsManagement(false);
      setContentIdMatching(false);
    }
  }, [active]);
  const [count, setCount] = useState("");
  useEffect(() => {
    onBusyChange?.(model.busy);
    return () => onBusyChange?.(false);
  }, [model.busy, onBusyChange]);
  const Container = embedded ? "div" : "main";
  const submitReason = !status.running
    ? "请先启动服务"
    : !environment?.ready
      ? "请先完成运行环境配置"
      : !uploadAccounts.some((account) => account.id === accountId && account.authorized)
        ? "请选择已授权的上传账号"
        : rightsManagement &&
            (!accounts.find((account) => account.id === accountId)?.browser?.saved ||
              accounts.find((account) => account.id === accountId)?.browser?.needsLogin)
          ? "请先在账号管理完成浏览器登录并保存"
          : !name.trim()
            ? "请填写剧名"
            : !share.trim()
              ? "请填写网盘分享链接"
              : "";

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void run(async () => {
      await youtubeService.request("/api/tasks", {
        resourceName: name.trim(),
        shareText: share.trim(),
        title: transferOnly || isEpisodeMode(mode) ? name.trim() : title.trim() || name.trim(),
        description: transferOnly ? "" : description,
        tags: transferOnly ? [] : tags
          .split(/[,，\n]/)
          .map((t) => t.trim())
          .filter(Boolean),
        privacy: transferOnly ? "private" : privacy,
        mode,
        compress: muted && compress,
        noUpload: false,
        rightsManagement: uploadMethod === "browser" && rightsManagement,
        contentIdMatching: uploadMethod === "browser" && rightsManagement && contentIdMatching,
        accountId,
        uploadMethod,
        episodeCount: count ? Number(count) : null,
        fast: false,
      });
      toast.success("任务已加入 YouTube 队列");
      if (onCreated) onCreated();
      else navigate("/youtube-drama/service");
      setShare("");
      setRightsManagement(false);
    });
  };

  return (
    <Container
      aria-label="添加 YouTube 任务"
      className="youtube-theme flex min-h-0 min-w-0 flex-1 flex-col bg-background"
    >
      {!embedded && <YoutubeServiceActions model={model} title="添加 YouTube 任务" />}
      <YoutubePageContent variant="form">
        <YoutubeServiceRequired model={model} />
        <YoutubeEnvironmentWarning model={model} />
        {!accounts.some((account) => account.authorized) && status.running && (
          <p className="text-xs leading-5 text-muted-foreground">
            请先前往{" "}
            <Link
              className="text-foreground underline underline-offset-4"
              to="/youtube-drama/accounts"
              onClick={onCancel}
            >
              账号管理
            </Link>{" "}
            完成授权
          </p>
        )}
        <form onSubmit={submit} className="flex min-w-0 flex-col gap-6">
          <fieldset
            disabled={locked || !status.running}
            className="grid min-w-0 gap-5 sm:grid-cols-2"
          >
            <legend className="mb-4 text-sm font-semibold">剧目素材</legend>
            <label className="grid gap-2 text-sm font-medium sm:col-span-2">
              剧名
              <Input
                className="h-7 rounded-md"
                required
                autoFocus={embedded}
                maxLength={100}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <label className="grid gap-2 text-sm font-medium sm:col-span-2">
              百度网盘分享链接及提取码
              <Textarea
                required
                value={share}
                onChange={(e) => setShare(e.target.value)}
                placeholder="https://pan.baidu.com/s/… 提取码…"
                className="min-h-24 resize-y"
              />
            </label>
            <label className="grid gap-2 text-sm font-medium">
              集数 <span className="sr-only">（可选）</span>
              <Input
                className="h-7 rounded-md"
                type="number"
                min={1}
                max={10000}
                step={1}
                value={count}
                onChange={(event) => setCount(event.target.value)}
                placeholder="留空自动识别"
              />
            </label>
            <label className="grid gap-2 text-sm font-medium">
              处理方式
              <YoutubeSelect
                label="处理方式"
                value={mode}
                onChange={(value) => {
                  setMode(value);
                  setCompress(false);
                }}
                options={[
                  { value: "merge", label: "合并并分离人声" },
                  { value: "episodes", label: "不合并，逐集分离并上传" },
                  { value: "mute", label: "合并并静音" },
                  { value: "episodes_mute", label: "不合并，逐集静音并上传" },
                ]}
              />
            </label>
            {isEpisodeMode(mode) && (
              <p className="text-xs leading-5 text-muted-foreground sm:col-span-2">
                按文件名中的数字顺序逐集{muted ? "移除音轨" : "分离人声"}，每集处理完成后上传。
                {!transferOnly && <>标题为“{name.trim().replace(/\s*-\s*MXS$/i, "").trimEnd() || "剧名"} - 第1集 - MXS”，描述、标签和可见性应用到每集</>}
              </p>
            )}
            {muted && (
              <div className="flex items-center justify-between gap-4 rounded-md bg-muted px-3 py-3 sm:col-span-2">
                <div className="space-y-1">
                  <label htmlFor="youtube-compress" className="text-sm font-medium">
                    高画质压缩
                  </label>
                  <p
                    id="youtube-compress-description"
                    className="text-xs leading-5 text-muted-foreground"
                  >
                    处理耗时更长，仅在文件变小时采用压缩结果
                  </p>
                </div>
                <Switch
                  id="youtube-compress"
                  aria-describedby="youtube-compress-description"
                  checked={compress}
                  onCheckedChange={setCompress}
                />
              </div>
            )}
          </fieldset>
          <fieldset
            disabled={locked || !status.running}
            className="grid min-w-0 gap-5 pt-2 sm:grid-cols-2"
          >
            <legend className="pr-3 text-sm font-semibold">上传设置</legend>
            <label className="grid gap-2 text-sm font-medium">
              上传方式
              <YoutubeSelect label="上传方式" value={uploadMethod} onChange={value => {setUploadMethod(value);setRightsManagement(false);}}
                options={[{value:"api",label:"YouTube API"},{value:"browser",label:"浏览器自动化"}]} />
            </label>
            <label className="grid gap-2 text-sm font-medium">
              上传频道
              <YoutubeSelect
                label="上传频道"
                value={accountId}
                onChange={setAccountId}
                options={
                  uploadAccounts.length
                    ? uploadAccounts.map((a) => ({
                        value: a.id,
                        label: `${a.browser?.channelName || a.name}${a.authorized ? "" : "（未授权）"}`,
                        disabled: !a.authorized,
                      }))
                    : [{ value: "default", label: "请先添加并授权账号", disabled: true }]
                }
              />
            </label>

            {!transferOnly && <label className="grid gap-2 text-sm font-medium">
              可见性
              <YoutubeSelect
                label="可见性"
                value={privacy}
                onChange={setPrivacy}
                options={[
                  { value: "private", label: "私密" },
                  { value: "unlisted", label: "不公开" },
                  { value: "public", label: "公开" },
                ]}
              />
            </label>}
            {uploadMethod === "browser" && <div className="flex items-center justify-between gap-4 rounded-md bg-muted px-3 py-3 sm:col-span-2">
              <div className="space-y-1">
                <label htmlFor="youtube-rights-management" className="text-sm font-medium">
                  版权维护
                </label>
                <p
                  id="youtube-rights-description"
                  className="text-xs leading-5 text-muted-foreground"
                >
                  {transferOnly
                    ? "仅上传文件，达到 100% 后关闭标签页。不填写资料，不提交发布。"
                    : "填写视频资料，设置全球获利、全球所有权和网络资产。上传完成后按所选可见性保存或发布。"}
                </p>
              </div>
              <Switch
                id="youtube-rights-management"
                aria-describedby="youtube-rights-description"
                checked={rightsManagement}
                onCheckedChange={setRightsManagement}
              />
            </div>}
            {uploadMethod === "browser" && rightsManagement && <div className="flex items-center justify-between gap-4 px-3 py-2 sm:col-span-2">
              <div className="space-y-1">
                <label htmlFor="youtube-content-id" className="text-sm font-medium">开启 Content ID 匹配</label>
                <p id="youtube-content-id-description" className="text-xs leading-5 text-muted-foreground">默认关闭。开启后，匹配政策设为全球屏蔽。</p>
              </div>
              <Switch id="youtube-content-id" aria-describedby="youtube-content-id-description" checked={contentIdMatching} onCheckedChange={setContentIdMatching} />
            </div>}
            {!transferOnly && <Accordion className="sm:col-span-2">
              <AccordionItem value="upload-info" className="border-0">
                <AccordionTrigger className="text-sm">
                  自定义视频信息
                  <span className="ml-2 mr-auto font-normal text-muted-foreground">可选</span>
                </AccordionTrigger>
                <AccordionContent className="h-auto pt-2 pb-3">
                  <div className="grid gap-4">
                    <label className="grid gap-2 text-sm font-medium">
                      上传标题
                      <Input
                        className="h-7 rounded-md"
                        maxLength={100}
                        disabled={isEpisodeMode(mode)}
                        value={title}
                        onChange={(e) => setTitle(e.target.value)}
                        placeholder={
                          isEpisodeMode(mode) ? "逐集模式自动使用剧名 - 第x集 - MXS" : "默认使用剧名"
                        }
                      />
                    </label>
                    <label className="grid gap-2 text-sm font-medium">
                      描述
                      <Textarea
                        maxLength={5000}
                        value={description}
                        onChange={(e) => setDescription(e.target.value)}
                      />
                    </label>
                    <label className="grid gap-2 text-sm font-medium">
                      标签
                      <Input
                        className="h-7 rounded-md"
                        value={tags}
                        onChange={(e) => setTags(e.target.value)}
                        placeholder="用逗号分隔"
                      />
                    </label>
                  </div>
                </AccordionContent>
              </AccordionItem>
            </Accordion>}
          </fieldset>
          <div
            className={`flex flex-wrap items-center justify-between gap-3 ${isYoutubeWeb ? "sticky bottom-0 z-10 bg-background py-4" : "pt-2"}`}
          >
            {embedded ? (
              <Button size="sm" variant="ghost" disabled={model.busy} onClick={onCancel}>
                取消
              </Button>
            ) : (
              <Button
                size="sm"
                variant="ghost"
                nativeButton={false}
                render={<Link to="/youtube-drama/service" />}
              >
                返回任务列表
              </Button>
            )}
            <div className="ml-auto flex flex-wrap items-center justify-end gap-3">
              {submitReason && !model.loading && (
                <p id="youtube-submit-reason" className="text-xs text-muted-foreground">
                  {submitReason}
                </p>
              )}
              <Button
                size="sm"
                type="submit"
                aria-describedby={submitReason ? "youtube-submit-reason" : undefined}
                disabled={locked || Boolean(submitReason)}
              >
                {model.busy ? "正在添加…" : "加入队列"}
              </Button>
            </div>
          </div>
        </form>
      </YoutubePageContent>
    </Container>
  );
}
