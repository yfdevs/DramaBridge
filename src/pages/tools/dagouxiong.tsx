import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { motion, useReducedMotion } from "motion/react";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/notifications";
import {
  ClapperboardPlayIcon,
  FolderOpenIcon,
  SettingsIcon,
  ClockIcon,
  LoaderIcon,
} from "@/components/ui/solar-icons";
import { WorkspaceActions } from "@/components/workspace-toolbar";
import { FourStepProgress } from "@/pages/shared/transfer-task-progress";
import { wechatVideoService, type StudioProgress } from "@/platforms/wechat-drama/service";

const steps = [
  "启动工作台并检查密钥",
  "切片与擦除字幕",
  "导入素材并生成分镜和资产",
  "录制工作台并保存截图",
] as const;
type Job = StudioProgress & {
  id: string;
  status: "idle" | "running" | "failed" | "complete";
  clips: number;
  output?: string;
};
const idle: Job = { id: "idle", status: "idle", title: "", stage: 0, message: "", clips: 0 };
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function DagouxiongPage() {
  const [job, setJob] = useState(idle);
  const navigate = useNavigate();
  const reduced = useReducedMotion();
  const running = job.status === "running";
  const failed = job.status === "failed";
  const complete = job.status === "complete";
  useEffect(
    () =>
      wechatVideoService.onStudioProgress((progress) => {
        const clip = progress.message.match(/^擦除第 (\d+)\/4 段/);
        setJob((current) =>
          current.status !== "running"
            ? current
            : {
                ...current,
                ...progress,
                clips:
                  progress.stage > 1
                    ? 4
                    : clip
                      ? Math.max(current.clips, Number(clip[1]) - 1)
                      : current.clips,
              },
        );
      }),
    [],
  );
  async function record() {
    const previous = job;
    setJob({ ...idle, id: crypto.randomUUID(), status: "running", message: "正在选择剧目目录…" });
    try {
      const output = await wechatVideoService.testStudioVideo();
      if (!output) {
        setJob(previous);
        return;
      }
      setJob((current) => ({
        ...current,
        status: "complete",
        stage: 4,
        clips: 4,
        output,
        message: "",
      }));
      toast.success("工作台录屏和 5 张截图已保存");
    } catch (error) {
      setJob((current) => ({ ...current, status: "failed", message: errorText(error) }));
    }
  }
  const phase = running ? "生成中" : failed ? "生成失败" : complete ? "已完成" : "待开始";
  const detail = job.message.replace(/ · /g, "，");
  const config = () => navigate("/app/config", { state: { returnRoute: "tools/dagouxiong" } });
  return (
    <main className="@container min-h-0 flex-1 overflow-auto font-workspace">
      <WorkspaceActions label="大狗熊操作">
        <Button size="sm" variant="ghost" onClick={config}>
          <SettingsIcon />
          工作台设置
        </Button>
        <Button
          size="sm"
          className="bg-[#218358] text-white hover:bg-[#1a704a] disabled:opacity-100"
          onClick={() => void record()}
          disabled={running}
          aria-busy={running}
        >
          {running ? <LoaderIcon className="motion-safe:animate-spin" /> : <FolderOpenIcon />}
          {running ? (
            <span className="motion-safe:shimmer">{phase}</span>
          ) : failed ? (
            "重新选择剧目"
          ) : complete ? (
            "选择下一部剧"
          ) : (
            "选择剧目并开始"
          )}
        </Button>
      </WorkspaceActions>
      <div className="mx-auto grid max-w-[960px] grid-cols-1 gap-8 px-5 py-5 @[700px]:px-8">
        <section aria-label="录屏进度">
          <FourStepProgress
            key={job.id}
            executionKey={"studio-" + job.id}
            steps={steps}
            title={job.title || "任务进度"}
            subtitle={<span className={running ? "motion-safe:shimmer" : undefined}>{phase}</span>}
            plain
            idle={job.status === "idle"}
            totalCount={4}
            reported={job.clips}
            processing={running}
            failed={failed}
            complete={complete}
            phase={phase}
            completedSteps={job.stage}
            detail={detail}
            material={{
              preparation: "准备视频片段",
              action: "擦除字幕",
              unit: "段",
              prepared: job.clips > 0 || /擦除第|加载字幕/.test(detail),
            }}
          />
        </section>
        <section aria-label="输出文件" className="text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <ClapperboardPlayIcon className="size-4 text-muted-foreground" />
            <h2 className="text-sm font-medium">{complete ? "已保存" : "预计输出"}</h2>
            <span className="ml-auto tabular-nums">1 个 MP4 录屏　5 张截图</span>
          </div>
          {job.output ? (
            <motion.div
              initial={reduced ? false : { opacity: 0, y: 5 }}
              animate={{ opacity: 1, y: 0 }}
              className="mt-3 space-y-3"
            >
              <p className="break-all leading-5 text-muted-foreground">{job.output}</p>
              <Button
                variant="outline"
                size="sm"
                onClick={() =>
                  void wechatVideoService
                    .revealStudioVideo()
                    .catch((error) => toast.error(errorText(error)))
                }
              >
                <FolderOpenIcon />
                打开输出目录
              </Button>
            </motion.div>
          ) : (
            <p className="mt-3 flex items-center gap-2 leading-5 text-muted-foreground">
              <ClockIcon className="size-4 shrink-0" />
              完成后自动打开剧目目录下的录屏文件夹
            </p>
          )}
          <div className="mt-3 space-y-1 leading-5 text-muted-foreground">
            <p>每段 61 秒，前 4 段擦除字幕后导入工作台，剩余片段在后台切割。</p>
            <p>
              开始前请退出大狗熊。首次运行需联网，生成资产会消耗模型额度。缺少密钥时会尝试保存全局火山方舟密钥。
            </p>
          </div>
        </section>
      </div>
    </main>
  );
}
