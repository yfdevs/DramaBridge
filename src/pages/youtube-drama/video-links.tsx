import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/notifications";
import type { YoutubeTask } from "@/platforms/youtube-drama/service";

async function copyLinks(urls: string[]) {
  try {
    await navigator.clipboard.writeText(urls.join("\n"));
    toast.success(urls.length === 1 ? "视频链接已复制" : `已复制 ${urls.length} 条视频链接`);
  } catch {
    toast.error("复制失败，请手动选择链接并复制");
  }
}

export function YoutubeVideoLinks({ result, warnMissing }: Pick<YoutubeTask, "result"> & { warnMissing?: boolean }) {
  const episodes = new Map((result?.episodes ?? []).map(row => [row.videoUrl, row.index]));
  const urls = [...new Set([...episodes.keys(), ...(result?.videoUrls ?? [])])]
    .filter((url): url is string => typeof url === "string" && /^https:\/\/youtu\.be\/[A-Za-z0-9_-]+$/.test(url));
  if (!urls.length) return warnMissing ? (
    <p role="status" className="shrink-0 rounded-md bg-[var(--youtube-warning-bg)] px-3 py-2 text-xs leading-5 text-[var(--youtube-warning-text)]">
      任务已完成，但未记录视频链接。请在对应频道核对上传结果。
    </p>
  ) : null;

  return (
    <section aria-label="视频链接" className="shrink-0 space-y-2">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-medium">视频链接（{urls.length}）</h3>
        {urls.length > 1 && (
          <Button size="xs" variant="outline" onClick={() => void copyLinks(urls)}>复制全部</Button>
        )}
      </div>
      <ul className="max-h-40 divide-y overflow-y-auto rounded-md border px-3">
        {urls.map(url => (
          <li key={url} className="flex items-center gap-2 py-2 text-xs">
            {episodes.has(url) && <span className="shrink-0 text-muted-foreground">第{episodes.get(url)}集</span>}
            <a href={url} target="_blank" rel="noreferrer" className="min-w-0 flex-1 select-text break-all underline underline-offset-4">{url}</a>
            <Button size="xs" variant="ghost" aria-label={`复制 ${url}`} onClick={() => void copyLinks([url])}>复制</Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
