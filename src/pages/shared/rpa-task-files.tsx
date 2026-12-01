import { useState } from "react";
import { Button } from "@/components/ui/button";
import type { createRpaTasksService } from "@/platforms/shared/rpa-tasks";

export function RpaTaskFiles({ service, onImported }: { service: Pick<ReturnType<typeof createRpaTasksService>, "template" | "importExcel">; onImported?(): void }) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [errors, setErrors] = useState<string[]>([]);
  const run = async (importing: boolean) => {
    setBusy(true); setMessage(""); setErrors([]);
    try {
      if (importing) {
        const result = await service.importExcel();
        if (result) {
          setMessage(`共 ${result.total} 行：成功 ${result.successCount}，跳过 ${result.skipCount}，失败 ${result.failCount}`);
          setErrors((result.errors ?? []).map(item => `第 ${item.row} 行：${item.message}`)); onImported?.();
        }
      } else { const file = await service.template(); if (file) setMessage("模板已保存"); }
    } catch (error) { setErrors([error instanceof Error ? error.message : String(error)]); }
    finally { setBusy(false); }
  };
  return <div className="space-y-2">
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(false)}>下载模板</Button>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(true)}>{busy ? "处理中…" : "导入 Excel"}</Button>
      {message && <span role="status" className="text-xs text-muted-foreground">{message}</span>}
    </div>
    {!!errors.length && <ul role="alert" className="max-h-48 overflow-auto text-xs text-destructive">{errors.map((error, index) => <li key={index}>{error}</li>)}</ul>}
  </div>;
}
