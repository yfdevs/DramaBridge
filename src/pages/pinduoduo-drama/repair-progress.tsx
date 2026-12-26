import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
  DialogFooter,
  DialogTrigger,
  DialogClose,
} from "@/components/ui/dialog";
import { rebuildLabel, type RepairDrama } from "@/platforms/pinduoduo-drama/episodes";

export function ReuseApprovedDialog({
  drama,
  busy,
  submit,
  open,
  onOpenChange,
}: {
  drama: RepairDrama;
  busy: boolean;
  submit: () => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger render={<Button size="sm" disabled={busy} />}>转入整剧重建</DialogTrigger>
      <DialogContent>
        <DialogTitle>使用已验收的成片重建整剧</DialogTitle>
        <DialogDescription>
          《{drama.title}》· {drama.accountName} · 原剧 ID {drama.topic}
        </DialogDescription>
        <p className="text-sm">
          共 {drama.episodes.length} 集成片，其中 {drama.episodes.filter(ep => ep.stage === "approved").length} 集已单独过审。
          确认后，应用会核对每集的原视频和验收版本，下载网盘全集并换入成片。
          请确认已复看全部成片，已有内容声明沿用原值。
          {drama.episodes.some(ep => !ep.declaration) && "未声明的集将按 AI 生成提交，请确认与实际内容相符。"}
        </p>
        <p className="text-sm text-destructive">
          全集和账号核对通过后，会删除原失败剧并重新上传、创建和绑定。删除不可撤销。
        </p>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" disabled={busy} />}>取消</DialogClose>
          <Button variant="destructive" disabled={busy} onClick={submit}>
            授权删除原剧并重建
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function RebuildStatus({ drama }: { drama: RepairDrama }) {
  const job = drama.rebuild;
  const failed = drama.episodes.find((ep) => ep.stage === "upload_failed");
  const hasDeleted =
    job && !["downloading", "checking", "prepared", "deleting"].includes(job.phase);
  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border bg-muted/35 px-3 py-2 text-xs"
    >
      <span className={failed ? "font-medium text-destructive" : job?.phase === "done" ? "font-medium text-[#18794e] dark:text-[#71d3a4]" : "font-medium"}>
        {rebuildLabel(drama) || "整剧重建"}
      </span>
      {job && (
        <span className="tabular-nums">
          已核对绑定 {job.published} / {job.count} 集
        </span>
      )}
      {!!job?.awaitingBinding && (
        <span className="tabular-nums">另有 {job.awaitingBinding} 集已收到发布回执</span>
      )}
      {job?.newTopic && <span className="select-text tabular-nums">新剧 ID {job.newTopic}</span>}
      <span className="min-w-0 text-muted-foreground">
        {job?.phase === "creating" && drama.recoveryNote ? drama.recoveryNote : failed
          ? (job?.phase === "deleting"
              ? "原剧删除结果待核对。"
              : hasDeleted
                ? "原剧已删除，重试会先核对历史进度。"
                : "原剧已保留。") + (failed.note || "请查看下方备注。")
          : job?.awaitingBinding
            ? "后台核对回执与真实集号，过审后自动补绑定。"
            : job?.phase === "done"
              ? "已核对新剧全部视频的绑定结果。"
              : job?.phase === "deleting"
                ? "正在核对原剧是否已删除。"
                : hasDeleted
                  ? "原剧已删除，正在创建和绑定新剧。"
                  : "全部问题集交接后，软件会下载网盘全集、换入成片并核对。素材齐全后删除原失败剧，再重新上传、建剧和绑定。"}
      </span>
    </div>
  );
}
