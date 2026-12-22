import { useState } from "react";
import { Button } from "@/components/ui/button";
import { AlertDialog, AlertDialogContent, AlertDialogHeader, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter, AlertDialogCancel } from "@/components/ui/alert-dialog";
import { OverflowText } from "@/components/ui/overflow-text";
import { toast } from "@/components/ui/notifications";
import { episodesService as api, type RepairDrama, type RepairCleanupPreview } from "@/platforms/pinduoduo-drama/episodes";

const size = (bytes: number) => bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(2)} GB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`;
export function RepairCleanupButton({ drama, disabled, onDone }: { drama: RepairDrama; disabled?: boolean; onDone: () => Promise<void> }) {
  const [preview, setPreview] = useState<RepairCleanupPreview>();
  const [busy, setBusy] = useState(false);
  if (!drama.episodes.length || !drama.episodes.every(ep => ["replaced", "rebuilt"].includes(ep.stage ?? "")) || (drama.rebuild && drama.rebuild.phase !== "done")) return null;
  return <>
    <Button size="xs" variant="outline" disabled={disabled || busy || !!drama.deleteBlocked}
      title="只清理本剧任务目录的本地素材，保留任务和平台视频"
      onClick={async event => {
        event.stopPropagation(); setBusy(true);
        try { const next = await api.cleanupPreview(drama); if (next.count) setPreview(next); else toast.info("本剧没有可清理的本地素材"); }
        catch (error) { toast.error(error instanceof Error ? error.message : String(error)); }
        finally { setBusy(false); }
      }}>{busy ? "处理中" : "清理素材"}</Button>
    <AlertDialog open={!!preview} onOpenChange={open => { if (!open && !busy) setPreview(undefined); }}>
      <AlertDialogContent onClick={event => event.stopPropagation()}>
        <AlertDialogHeader>
          <AlertDialogTitle>清理已完成剧目的本地素材？</AlertDialogTitle>
          <AlertDialogDescription>《{preview?.title}》· {preview?.count} 个文件，预计可清理 {size(preview?.bytes ?? 0)}。</AlertDialogDescription>
        </AlertDialogHeader>
        <p className="text-sm">保留任务记录、修改方案、审核、视频 ID 和共享网盘缓存。平台已发布的视频不受影响；本地素材删除后无法撤销，复剪需重新下载。</p>
        <div className="max-h-44 overflow-auto rounded-md border p-2 text-xs text-muted-foreground">
          {preview?.files.map(file => <OverflowText key={file.path}>{file.path}</OverflowText>)}
          {!!preview?.omitted && <p>另有 {preview.omitted} 个文件</p>}
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>取消</AlertDialogCancel>
          <Button variant="destructive" disabled={busy || !preview} onClick={async () => {
            if (!preview) return; setBusy(true);
            try {
              const result = await api.cleanup(drama, preview.revision);
              if (result.cleaned) toast.success(`已清理 ${result.count} 个文件，约 ${size(result.bytes)}`);
              else toast.error(`已清理 ${result.count} 个文件，部分素材未删除：${result.errors.slice(0, 2).join("；")}`);
              setPreview(undefined); await onDone();
            } catch (error) { toast.error(error instanceof Error ? error.message : String(error)); setPreview(undefined); }
            finally { setBusy(false); }
          }}>{busy ? "正在清理" : "确认清理素材"}</Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </>;
}
