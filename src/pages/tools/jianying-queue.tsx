import { StatusTag } from "@/components/ui/status-tag";
import { taskStatusTone } from "@/pages/shared/task-status-tone";
import { UndoIcon } from "@/components/ui/solar-icons";
import { StateView } from "@/components/ui/state-view";
import { ManagementTableSkeleton } from "@/pages/shared/management-skeleton";
import { FilterSearchField, FilterToolbar } from "@/components/filter-controls";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { ListFilterMenu } from "@/components/list-filter-menu";
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from "@/components/ui/table";
import { jianying, type JianyingQueueState } from "@/platforms/jianying/service";

const labels = {waiting:"等待中",running:"处理中",success:"已完成",failed:"处理失败",cancelled:"已停止"};
export function JianyingQueue({queue,loading,pending,action}: {
  queue: JianyingQueueState; loading: boolean; pending: boolean; action: (work:()=>Promise<unknown>)=>Promise<void>;
}) {
  const [keyword,setKeyword]=useState("");
  const [filter,setFilter]=useState<string[]>([]);
  const tasks=queue.tasks.filter(task=>(!filter.length || filter.includes(task.status)) && task.name.toLowerCase().includes(keyword.trim().toLowerCase()));
  const filtered = Boolean(keyword.trim() || filter.length);
  return <section aria-label="剪映任务列表" className="flex min-h-0 min-w-0 flex-1 flex-col">
    <FilterToolbar label="任务筛选" className="shrink-0 pl-2.5 pr-4 py-1.5">
      <ListFilterMenu label="筛选任务状态" groups={[{
        key:"status", label:"任务状态", values:filter, defaultValue:"", onValuesChange:setFilter,
        options:[{value:"",label:"全部"},...Object.entries(labels).map(([value,label])=>({value,label:label.replace(/^已/, "")}))],
      }]} />
      <FilterSearchField label="搜索剧名" placeholder="搜索剧名" value={keyword} onChange={setKeyword} />
      <span className="ml-auto text-xs tabular-nums text-muted-foreground">
        {!queue.running && queue.tasks.some(task => task.status === "waiting") && "等待启动 · "}
        共 {tasks.length} 个任务
      </span>
    </FilterToolbar>
    <Table stickyActions className="min-w-[940px] table-fixed" aria-busy={loading}>
      <TableHeader><TableRow>
        <TableHead className="w-36">剧名</TableHead>
        <TableHead>来源目录</TableHead>
        <TableHead className="w-24">状态</TableHead>
        <TableHead>当前进度</TableHead>
        <TableHead className="w-24">时长（秒）</TableHead>
        <TableHead className="w-20">视频块数</TableHead>
        <TableHead className="w-20">音频块数</TableHead>
        <TableHead className="w-36">操作</TableHead>
      </TableRow></TableHeader>
      <TableBody data-skeleton-transition>
        {tasks.map(task=><TableRow key={task.id}>
          <TableCell className="max-w-64"><div className="truncate font-medium" title={task.name}>{task.name}</div></TableCell>
          <TableCell><div className="truncate text-muted-foreground" title={task.source}>{task.source}</div></TableCell>
          <TableCell><StatusTag tone={taskStatusTone(task.status)}>{labels[task.status]}</StatusTag></TableCell>
          <TableCell className="max-w-80">
            <p className={task.status === "running" ? "truncate motion-safe:shimmer" : "truncate"} title={task.message}>
              {task.message}
            </p>
          </TableCell>
          <TableCell>{task.settings.minSeconds}–{task.settings.maxSeconds}</TableCell>
          <TableCell>{task.settings.videoBlocksMin}–{task.settings.videoBlocksMax}</TableCell>
          <TableCell>{task.settings.audioBlocksMin}–{task.settings.audioBlocksMax}</TableCell>
          <TableCell><div className="flex gap-1">
            {task.output && <Button size="sm" variant="ghost" disabled={pending} onClick={()=>void action(()=>jianying.openTaskOutput(task.id))}>结果</Button>}
            {["failed","cancelled"].includes(task.status) && <Button size="sm" variant="ghost" disabled={pending} onClick={()=>void action(()=>jianying.retryTask(task.id))}>重试</Button>}
            {task.status!=="running" && <Button size="sm" variant="ghost" disabled={pending} onClick={()=>void action(()=>jianying.removeTask(task.id))}>移除</Button>}
          </div></TableCell>
        </TableRow>)}
        {loading && !queue.tasks.length ? (
          <ManagementTableSkeleton
            columns={["w-3/4", "w-24", "w-12", "w-4/5", "w-12", "w-10", "w-10", "h-5 w-16"]}
          />
        ) : !tasks.length && (
          <TableRow>
            <TableCell colSpan={8} className="p-3">
              <StateView
                variant={filtered ? "search" : "video"}
                title={filtered ? "没有匹配的任务" : "暂无任务"}
                description={filtered ? "试试其他剧名或任务状态" : "点击添加任务选择视频文件夹"}
                action={filtered && (
                  <Button size="sm" variant="outline" onClick={() => { setKeyword(""); setFilter([]); }}><UndoIcon data-icon="inline-start" />清除筛选</Button>
                )}
              />
            </TableCell>
          </TableRow>
        )}
      </TableBody>
    </Table>
  </section>;
}
