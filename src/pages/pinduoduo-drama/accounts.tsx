import { useCallback, useEffect, useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { pinduoduoDramaService, type PinduoduoBackendAccount } from "@/platforms/pinduoduo-drama/service";

const blank: PinduoduoBackendAccount = { name: "", creatorName: "", phone: "", enabled: true };
export function PinduoduoAccounts() {
  const [accounts, setAccounts] = useState<PinduoduoBackendAccount[]>([]);
  const [draft, setDraft] = useState(blank), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const id = useId();
  const load = useCallback(async () => {
    try { setAccounts(await pinduoduoDramaService.allAccounts()); setError(""); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const save = async () => {
    setBusy(true); setError("");
    try { await pinduoduoDramaService.saveAccount(draft); setDraft(blank); await load(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };
  return <section className="space-y-3 rounded-lg border p-4" aria-label="拼多多发布账号管理">
    <div className="flex items-center justify-between"><h2 className="text-sm font-medium">发布账号</h2><Button size="sm" variant="outline" disabled={busy} onClick={() => void load()}>刷新</Button></div>
    <p className="text-xs text-muted-foreground">修改账号后，请重新启动拼多多服务。</p>
    <div className="space-y-2">{accounts.map(account => <div key={account.id} className="flex flex-wrap items-center justify-between gap-2 text-xs">
      <span>{account.name} · {account.creatorName} · {account.phone} · {account.enabled ? "启用" : "停用"}</span>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => setDraft(account)}>编辑</Button>
    </div>)}{!accounts.length && <p className="text-xs text-muted-foreground">暂无账号</p>}</div>
    <form onSubmit={event => { event.preventDefault(); void save(); }} className="space-y-3 border-t pt-3">
      <h3 className="text-xs font-medium">{draft.id ? "编辑账号" : "新增账号"}</h3>
      <div className="grid gap-3 sm:grid-cols-3">{([
        ["name", "账号名称"], ["creatorName", "主播名称"], ["phone", "手机号"],
      ] as const).map(([key, label]) => <div key={key} className="space-y-1"><label htmlFor={`${id}-${key}`} className="text-xs">{label}</label><Input id={`${id}-${key}`} required disabled={busy} value={draft[key]} onChange={event => setDraft({ ...draft, [key]: event.target.value })} /></div>)}</div>
      <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={draft.enabled} disabled={busy} onChange={event => setDraft({ ...draft, enabled: event.target.checked })} />启用账号</label>
      <div className="flex gap-2"><Button size="sm" disabled={busy} type="submit">{busy ? "保存中…" : "保存账号"}</Button>{draft.id && <Button size="sm" type="button" variant="outline" disabled={busy} onClick={() => setDraft(blank)}>取消编辑</Button>}</div>
    </form>
    {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
  </section>;
}
