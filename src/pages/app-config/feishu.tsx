import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ConfigPanelSection, ConfigSection } from "@/pages/shared/configuration-page";
import { feishuService, type FeishuSettings } from "@/platforms/feishu/service";

export function FeishuConfiguration() {
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState<FeishuSettings>();
  const [draft, setDraft] = useState({ appId: "", appSecret: "" });
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const request = useRef(0);
  const changed = saved && (draft.appId !== saved.appId || !!draft.appSecret);
  const needsSecret = !saved?.hasSecret || draft.appId.trim() !== saved.appId;

  async function run(action: "load" | "save" | "test") {
    const id = ++request.current;
    setBusy(action);
    setError("");
    setMessage("");
    try {
      if (action === "test") {
        await feishuService.test();
        if (id !== request.current) return;
        setMessage("应用凭证验证成功，尚未检查具体表格的访问权限");
        return;
      }
      const settings = action === "load" ? await feishuService.settings() : await feishuService.save({
        appId: draft.appId.trim(), appSecret: draft.appSecret.trim() || undefined,
      });
      if (id !== request.current) return;
      setSaved(settings);
      setDraft({ appId: settings.appId, appSecret: "" });
      if (action === "save") setMessage("飞书连接已保存，可测试连接");
    } catch (e) {
      if (id === request.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (id === request.current) setBusy("");
    }
  }

  return (
    <ConfigPanelSection title="飞书表格" description="">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs leading-relaxed text-muted-foreground">可选。使用拼多多飞书资源或封面资料时配置，表格链接已内置。</p>
        <Button size="sm" variant="outline" type="button" onClick={() => {
          setOpen(true);
          void run("load");
        }}>配置飞书连接</Button>
      </div>
      <Dialog open={open} onOpenChange={next => {
        if (busy === "save") return;
        setOpen(next);
        if (!next) {
          ++request.current;
          setBusy("");
          setSaved(undefined);
          setDraft({ appId: "", appSecret: "" });
        }
      }}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>飞书表格连接</DialogTitle>
            <DialogDescription>各平台共用此连接。请在飞书开放平台获取应用凭证，并授权应用访问表格。</DialogDescription>
          </DialogHeader>
          {busy === "load" && <p role="status">正在读取配置…</p>}
          {saved && (
            <fieldset disabled={!!busy} className="min-w-0">
              <ConfigSection config={draft} section={{ title: "连接信息", description: "", layout: "compact" }}
                fields={[
                  { key: "appId", label: "App ID", placeholder: "cli_…" },
                  { key: "appSecret", label: "App Secret", type: "password", description: "密钥加密保存在本机",
                    placeholder: needsSecret ? "请输入应用密钥" : "已保存，留空保留原密钥" },
                ]}
                onChange={(key, value) => {
                  setError("");
                  setMessage("");
                  setDraft(previous => ({ ...previous, [key]: value }));
                }}
              />
            </fieldset>
          )}
          {error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
          {message && <p role="status" className="text-sm text-muted-foreground">{message}</p>}
          <DialogFooter>
            {!saved && !busy && <Button variant="outline" onClick={() => void run("load")}>重新读取</Button>}
            {saved && <>
              <Button variant="outline" disabled={!!busy || !!changed || !saved.hasSecret}
                onClick={() => void run("test")}>{busy === "test" ? "连接中…" : "测试连接"}</Button>
              <Button disabled={!!busy || !changed || !draft.appId.trim() || (needsSecret && !draft.appSecret.trim())}
                onClick={() => void run("save")}>{busy === "save" ? "保存中…" : "保存飞书连接"}</Button>
            </>}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </ConfigPanelSection>
  );
}
