import { StatusTag } from "@/components/ui/status-tag";
import { taskStatusTone } from "@/pages/shared/task-status-tone";
import { RepairReplayLink } from "./repair-replay-link";
import { useEffect, useState } from "react";
import { useLocation } from "react-router-dom";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { BasicSelect } from "@/components/ui/basic-select";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupTextarea } from "@/components/ui/input-group";
import { Trace, TraceCollapsible, TraceCollapsibleContent, TraceCollapsibleTrigger, TraceDescription, TraceIcon, TraceLine, TraceTitle } from "@/components/ui/trace";
import { Message, MessageContent, MessageHeader } from "@/components/ui/message";
import { PlayIcon, CheckIcon, CircleAlertIcon, CopyIcon, FileTextIcon, FolderOpenIcon, LoaderIcon, StopCircleIcon } from "@/components/ui/solar-icons";
import { pinduoduoScriptAiService as service, type PinduoduoScriptAiConfig, type WorkbuddyBuiltinModel, type PinduoduoReviewState } from "@/platforms/pinduoduo-drama/script-ai-service";

const defaults: PinduoduoScriptAiConfig = { source: "workbuddy", model: "minimax-m3.1-flash", baseUrl: "", api: "openai-completions", maxTokens: 4096, timeoutMs: 50000, hasApiKey: false, reviewPrompt: "" };
const initial: PinduoduoReviewState = { status: "idle", steps: [] };
function seconds(value: number) { return `${Math.floor(value / 60)}:${Math.floor(value % 60).toString().padStart(2, "0")}`; }

export function PinduoduoScriptAiPage() {
  const location = useLocation();
  const repairInput = location.state as { reviewUrl?: string; reviewInstructions?: string } | null;
  const [config, setConfig] = useState(defaults);
  const [templates, setTemplates] = useState<Array<{ id: string; name: string; prompt: string }>>([]);
  const [models, setModels] = useState<WorkbuddyBuiltinModel[]>([]);
  const [task, setTask] = useState(initial);
  const [url, setUrl] = useState(repairInput?.reviewUrl ?? "");
  const [instructions, setInstructions] = useState(repairInput?.reviewInstructions ?? "");
  const [apiKey, setApiKey] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [catalogError, setCatalogError] = useState("");
  const [showEvidence, setShowEvidence] = useState(false);
  const running = task.status === "running";
  useEffect(() => {
    if (repairInput?.reviewUrl) { setUrl(repairInput.reviewUrl); setInstructions(repairInput.reviewInstructions ?? ""); }
  }, [location.key]);
  const locked = loading || busy || running;
  const selected = models.find(model => model.id === config.model);
  const result = task.result?.sourceUrl === url.trim() ? task.result : undefined;
  const validUrl = (() => { try { const value = new URL(url.trim()); return ["http:", "https:"].includes(value.protocol) && !value.username && !value.password; } catch { return false; } })();
  const currentStep = [...task.steps].reverse().find(step => step.status === "running");
  const statusText = running ? currentStep?.title || "正在准备分析" : task.status === "completed" ? (task.steps.some(step => step.id === "report" && step.status === "warning") ? "已保存分段分析" : "分析已完成") : task.status === "cancelled" ? "任务已取消" : task.status === "failed" ? "分析未完成" : "准备分析";
  const title = url.trim() ? (() => { try { return new URL(url.trim()).hostname; } catch { return "视频链接"; } })() : "视频链接";

  async function loadModels() {
    try { const catalog = await service.listWorkbuddyBuiltins(); setModels(catalog.models); setCatalogError(""); }
    catch (error) { setCatalogError(error instanceof Error ? error.message : String(error)); }
  }
  useEffect(() => {
    const unsubscribe = service.subscribeReview(setTask);
    let live = true;
    void Promise.all([service.getConfig(), service.reviewTemplates(), service.reviewState()]).then(([config, templates, state]) => {
      if (!live) return;
      setConfig(config); setTemplates(templates); setTask(state);
      if (state.result && !repairInput?.reviewUrl) setUrl(state.result.sourceUrl);
    }).catch(error => { if (live) setError(String(error.message ?? error)); }).finally(() => { if (live) setLoading(false); });
    void loadModels();
    return () => { live = false; unsubscribe(); };
  }, []);
  function update(patch: Partial<PinduoduoScriptAiConfig>) { setConfig(current => ({ ...current, ...patch })); setNotice(""); }
  async function save() {
    const saved = await service.saveConfig({ ...config, apiKey }); setConfig(saved); setApiKey(""); return saved;
  }
  async function start() {
    setError(""); setNotice(""); setBusy(true); setShowEvidence(false);
    try { await save(); setTask(await service.startReview({ url: url.trim(), instructions: instructions.trim() || undefined })); }
    catch (error) { setError(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }
  async function testModel() {
    setBusy(true); setError(""); setNotice("");
    try { await save(); const result = await service.run({ action: "test" }); setNotice(`${result.text} · ${(result.elapsedMs / 1000).toFixed(1)} 秒`); }
    catch (error) { setError(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }
  async function copyReport() {
    try { await navigator.clipboard.writeText(result?.report ?? ""); setNotice("报告已复制"); }
    catch { setError("无法复制，请打开输出目录查看分析报告"); }
  }
  const action = (work: () => Promise<unknown>) => { void work().catch(error => setError(error instanceof Error ? error.message : String(error))); };

  return <main className="mx-auto flex w-full max-w-5xl min-w-0 flex-col gap-8 p-4 md:p-6 lg:p-8">
    <header className="flex flex-wrap items-start justify-between gap-4">
      <div className="space-y-1.5"><h1 className="text-xl font-semibold tracking-tight">短剧视频分析</h1><p className="max-w-prose text-sm leading-relaxed text-muted-foreground">贴入视频链接，结合画面与对白，定位内容风险并整理改剧建议。</p></div>
      <StatusTag tone={taskStatusTone(task.status)} className="gap-1.5 py-1">{running ? <LoaderIcon className="size-3.5 animate-spin motion-reduce:animate-none" /> : <FileTextIcon className="size-3.5" />}{statusText}</StatusTag>
    </header>

    <section aria-label="视频分析任务" className="space-y-4">
      <form onSubmit={event => { event.preventDefault(); if (!locked && validUrl && config.reviewPrompt.trim()) void start(); }}>
        <Label htmlFor="review-url" className="sr-only">视频直链</Label>
        <InputGroup className="h-auto">
          <InputGroupTextarea id="review-url" value={url} onChange={event => setUrl(event.target.value)} disabled={locked} rows={3} className="min-h-28 max-h-48 overflow-y-auto px-4 py-4 text-sm leading-relaxed" placeholder="粘贴 MP4 视频直链，开始分析…" aria-describedby="review-url-help" />
          <InputGroupAddon align="block-end" className="flex-wrap justify-between gap-3 px-3 pb-3">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <BasicSelect
                aria-label="分析模板"
                className="w-fit max-w-56"
                triggerClassName="text-xs"
                items={[
                  ...templates.map(({ id, name }) => ({ value: id, label: name })),
                  { value: "custom", label: "自定义提示词", disabled: true },
                ]}
                value={templates.find(template => template.prompt === config.reviewPrompt)?.id ?? "custom"}
                disabled={locked}
                onValueChange={id => {
                  const template = templates.find(item => item.id === id);
                  if (template) update({ reviewPrompt: template.prompt });
                }}
              />
              {config.source === "workbuddy" ? <BasicSelect
                aria-label="分析模型"
                className="w-fit max-w-64"
                triggerClassName="text-xs"
                items={[
                  ...(!selected ? [{ value: config.model, label: config.model }] : []),
                  ...models.map(model => ({
                    value: model.id,
                    label: model.name,
                    detail: model.promotion ? ` · ${model.promotion}` : undefined,
                  })),
                ]}
                value={config.model}
                disabled={locked}
                onValueChange={model => update({ model })}
              /> : <span className="max-w-56 truncate text-xs text-muted-foreground">{config.model || "请配置模型"}</span>}
            </div>
            {running ? <InputGroupButton key="stop" type="button" size="sm" variant="outline" onClick={event => { event.preventDefault(); event.stopPropagation(); action(() => service.cancel()); }}><StopCircleIcon className="size-4" />停止分析</InputGroupButton> : <InputGroupButton key="start" size="sm" variant="default" type="submit" disabled={locked || !validUrl || !config.model.trim() || !config.reviewPrompt.trim()}><PlayIcon className="size-4" />{busy ? "正在准备…" : "开始分析"}</InputGroupButton>}
          </InputGroupAddon>
        </InputGroup>
      </form>
      <div id="review-url-help" className="flex flex-wrap justify-between gap-2 text-xs leading-relaxed text-muted-foreground"><span>支持 HTTP(S) 视频直链 · 最长 20 分钟 · 最大 512MB</span><span>按时间取样，结果用于辅助判断</span></div>
      {url.trim() && !validUrl && <p role="alert" className="text-sm text-destructive">请填写完整的 HTTP(S) 视频链接。</p>}
      {catalogError && <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"><span>{catalogError}</span><Button variant="link" size="sm" disabled={locked} onClick={() => void loadModels()}>重新加载模型</Button></div>}
      <details className="group rounded-lg border px-4 py-3">
        <summary className="cursor-pointer text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring">分析要求与模型设置</summary>
        <div className="mt-5 grid min-w-0 gap-5 lg:grid-cols-2">
          <div className="space-y-4">
            <div className="space-y-2"><Label htmlFor="review-instructions">本次补充要求</Label><Textarea id="review-instructions" value={instructions} disabled={locked} onChange={event => setInstructions(event.target.value)} maxLength={12000} rows={3} placeholder="例如：重点检查人物冲突、危险动作和字幕中的不当用语。" /></div>
            <div className="space-y-2"><Label htmlFor="review-prompt">提示词模板</Label><Textarea id="review-prompt" value={config.reviewPrompt} disabled={locked} onChange={event => update({ reviewPrompt: event.target.value })} maxLength={20000} rows={8} className="text-sm leading-relaxed" /><p className="text-xs leading-relaxed text-muted-foreground">开始分析时自动保存。视频信息、对白与画面观察会自动补充到模板之后。</p></div>
          </div>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="ai-source">模型来源</Label>
              <BasicSelect<PinduoduoScriptAiConfig["source"]>
                id="ai-source"
                items={[
                  { value: "workbuddy", label: "WorkBuddy 内置模型" },
                  { value: "custom", label: "自定义接口" },
                ]}
                value={config.source}
                disabled={locked}
                onValueChange={source => {
                  setApiKey("");
                  update({ source, baseUrl: "", model: source === "workbuddy" ? "minimax-m3.1-flash" : "" });
                }}
              />
            </div>
            {config.source === "custom" && <>
              <div className="space-y-2"><Label htmlFor="ai-base-url">API 地址</Label><Input id="ai-base-url" value={config.baseUrl} disabled={locked} onChange={event => update({ baseUrl: event.target.value })} placeholder="https://your-provider.example/v1" /></div>
              <div className="space-y-2"><Label htmlFor="ai-model">模型名称</Label><Input id="ai-model" value={config.model} disabled={locked} onChange={event => update({ model: event.target.value })} placeholder="支持图片输入的模型 ID" /></div>
              <div className="space-y-2">
                <Label htmlFor="ai-protocol">接口协议</Label>
                <BasicSelect<PinduoduoScriptAiConfig["api"]>
                  id="ai-protocol"
                  items={[
                    { value: "openai-completions", label: "Chat Completions" },
                    { value: "openai-responses", label: "Responses" },
                    { value: "anthropic-messages", label: "Anthropic Messages" },
                  ]}
                  value={config.api}
                  disabled={locked}
                  onValueChange={api => update({ api })}
                />
              </div>
              <div className="space-y-2"><Label htmlFor="ai-key">API Key</Label><Input id="ai-key" type="password" autoComplete="off" value={apiKey} disabled={locked} onChange={event => setApiKey(event.target.value)} placeholder={config.hasApiKey ? "已保存，留空保留" : "输入 API Key"} /></div>
            </>}
            <p className="text-xs leading-relaxed text-muted-foreground">请选择支持图片输入的模型。WorkBuddy 需保持运行并登录。对白识别使用已配置并登录的剪映；不可用时会标注音频检查缺失。</p>
            <Button variant="outline" disabled={locked || !config.model.trim() || !config.reviewPrompt.trim()} onClick={() => void testModel()}>{busy ? "正在连接…" : "保存并测试模型"}</Button>
          </div>
        </div>
      </details>
    </section>

    {(error || task.error) && <Alert variant="destructive" role="alert"><AlertTitle>{task.status === "cancelled" ? "任务已取消" : "暂时无法完成"}</AlertTitle><AlertDescription className="break-words">{error || task.error}</AlertDescription></Alert>}
    {notice && <p role="status" className="text-sm text-muted-foreground">{notice}</p>}

    {task.steps.length > 0 && <section aria-label="分析过程" className="space-y-3">
      <div className="flex items-center justify-between gap-3"><h2 className="text-sm font-medium">分析过程</h2><span role="status" aria-live="polite" className="text-xs text-muted-foreground">{statusText}</span></div>
      <Trace>{task.steps.map(step => <TraceCollapsible key={step.id} defaultOpen={step.status === "running" || step.status === "warning" || step.status === "failed"}>
        <TraceCollapsibleTrigger><TraceLine status={step.status === "running" ? "running" : step.status === "failed" || step.status === "warning" ? "error" : undefined}>
          <TraceIcon>{step.status === "running" ? <LoaderIcon className="animate-spin motion-reduce:animate-none" /> : step.status === "completed" ? <CheckIcon /> : <CircleAlertIcon />}</TraceIcon><TraceTitle>{step.title}</TraceTitle><TraceDescription><StatusTag tone={step.status === "warning" ? "waiting" : taskStatusTone(step.status)}>{step.status === "running" ? "进行中" : step.status === "completed" ? "完成" : step.status === "warning" ? "部分缺失" : "未完成"}</StatusTag>{step.elapsedMs !== undefined ? ` · ${(step.elapsedMs / 1000).toFixed(1)}s` : ""}</TraceDescription>
        </TraceLine></TraceCollapsibleTrigger>
        {step.detail && <TraceCollapsibleContent><pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words text-xs leading-relaxed">{step.detail}</pre></TraceCollapsibleContent>}
      </TraceCollapsible>)}</Trace>
    </section>}

    {result ? <section aria-label="分析结果" className="min-w-0 space-y-6 border-t pt-6">
      <Message><MessageContent className="gap-4"><MessageHeader className="flex-wrap justify-between gap-3 px-0"><span className="flex items-center gap-2"><FileTextIcon className="size-4" />分析报告 · {selected?.name || result.model}</span><span className="tabular-nums">{seconds(result.durationSeconds)} 视频 · {result.sampleCount} 张取样 · {(result.elapsedMs / 1000).toFixed(0)} 秒</span></MessageHeader>
        <div className="flex flex-wrap items-center gap-2"><Badge variant="outline">画面间隔约 {result.intervalSeconds}s</Badge><StatusTag tone={result.audioReviewed ? "success" : "waiting"}>{result.audioReviewed ? "已识别对白" : "音频未完成检查"}</StatusTag><Button variant="ghost" size="sm" onClick={() => void copyReport()}><CopyIcon className="size-3.5" />复制报告</Button><Button variant="ghost" size="sm" onClick={() => action(() => service.openReviewOutput())}><FolderOpenIcon className="size-3.5" />输出目录</Button></div>
        {result.warnings.map(warning => <Alert key={warning}><AlertTitle>检查范围说明</AlertTitle><AlertDescription>{warning}</AlertDescription></Alert>)}
        <article className="review-markdown min-w-0 max-w-none text-sm leading-7 [&_a]:text-primary [&_a]:underline [&_a]:underline-offset-4 [&_h1]:mb-4 [&_h1]:text-xl [&_h1]:font-semibold [&_h2]:mt-8 [&_h2]:mb-3 [&_h2]:text-lg [&_h2]:font-semibold [&_h3]:mt-6 [&_h3]:mb-2 [&_h3]:font-semibold [&_p]:my-3 [&_ul]:my-3 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:my-3 [&_ol]:list-decimal [&_ol]:pl-5 [&_li]:my-1 [&_table]:w-full [&_table]:text-left [&_th]:border-b [&_th]:p-2 [&_th]:font-medium [&_td]:border-b [&_td]:p-2 [&_td]:align-top [&_pre]:overflow-auto [&_pre]:rounded-lg [&_pre]:bg-muted [&_pre]:p-4 [&_code]:break-words [&_blockquote]:border-l [&_blockquote]:pl-4 [&_blockquote]:text-muted-foreground">
          <ReactMarkdown remarkPlugins={[remarkGfm]} components={{ table: ({ children }) => <div className="my-4 w-full overflow-x-auto"><table>{children}</table></div>, img: ({ alt }) => <span>{alt}</span>, a: ({ children, href }) => href?.startsWith("#replay/") ? <RepairReplayLink href={href}>{children}</RepairReplayLink> : <a href={href} target="_blank" rel="noreferrer noopener">{children}</a> }}>{result.report}</ReactMarkdown>
        </article>
      </MessageContent></Message>
      <div className="space-y-3 border-t pt-5"><div className="flex items-center justify-between"><h2 className="text-sm font-medium">画面证据</h2>{result.evidence.length > 3 && <Button variant="ghost" size="sm" onClick={() => setShowEvidence(value => !value)}>{showEvidence ? "收起" : `查看全部 ${result.evidence.length} 组`}</Button>}</div><div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">{(showEvidence ? result.evidence : result.evidence.slice(0, 3)).map(item => <button key={item.id} type="button" onClick={() => action(() => service.openReviewEvidence(item.id))} className="group min-w-0 overflow-hidden rounded-lg border text-left outline-none transition-colors hover:border-foreground/30 focus-visible:ring-2 focus-visible:ring-ring"><img src={item.thumbnail} alt={`${seconds(item.startSeconds)} 至 ${seconds(item.endSeconds)} 的取样画面`} loading="lazy" className="aspect-video w-full bg-muted object-contain" /><span className="flex justify-between gap-2 px-3 py-2 text-xs text-muted-foreground"><span className="tabular-nums">{seconds(item.startSeconds)}–{seconds(item.endSeconds)}</span><span>打开原图</span></span></button>)}</div></div>
    </section> : !running && !task.steps.length && <section className="flex min-h-40 flex-col items-center justify-center gap-3 border-t py-8 text-center text-muted-foreground"><FileTextIcon className="size-7" /><div className="space-y-1"><h2 className="text-sm font-medium text-foreground">从一段短剧开始</h2><p className="max-w-prose text-sm leading-relaxed">分析完成后，这里会显示带时间位置的报告和取样证据。</p></div><span className="sr-only">{title}</span></section>}
  </main>;
}
