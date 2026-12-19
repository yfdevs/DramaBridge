import { useState } from "react";
import { pinduoduoFullSourceDefaults } from "@/platforms/pinduoduo-drama/defaults";
import {
  ConfigSection,
  ConfigurationPageFrame,
  type ConfigSectionDefinition,
  usePlatformConfig,
} from "@/pages/shared/configuration-page";
import {
  type PinduoduoDramaConfig,
  type PinduoduoDramaConfigResult,
  pinduoduoDramaService,
} from "@/platforms/pinduoduo-drama/service";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/notifications";

const emptyConfig: PinduoduoDramaConfig = {
  ...pinduoduoFullSourceDefaults,
  accountProfileName: "default",
  creatorName: "",
  browserExecutablePath: "",
  headless: "false",
  runDataDir: ".drama-runs/pinduoduo-drama",
  logRetentionDays: "3",
  taskPollIntervalMinutes: "120",
  videoUploadTimeoutMinutes: "60",
  localEpisodeVideoRoot: "",
  baiduNetdiskDownloadRetryAttempts: "3",
};

const sections: ConfigSectionDefinition<PinduoduoDramaConfig>[] = [
  {
    title: "全集链接",
    description: "自动查询进度表和新剧表，按剧名匹配。进度表优先，本地导入优先于飞书。",
    fields: [
      { key: "sourceCacheDays", label: "飞书缓存天数", type: "number", suffix: "天", min: 1, step: 1,
        description: "默认 3 天，到期后重新获取。本地导入长期保留。" },
    ],
  },
  {
    title: "浏览器",
    description: "",
    fields: [
      {
        key: "browserExecutablePath",
        label: "浏览器路径",
        description: "实例、采集和改剧共用，留空使用本机 Google Chrome",
      },
      {
        kind: "switch",
        key: "headless",
        label: "隐藏浏览器窗口",
        description: "适用于传剧和改剧自动化，手动登录时显示窗口",
        activeLabel: "已隐藏",
        inactiveLabel: "显示窗口",
      },
    ],
  },
  {
    title: "任务与上传",
    description: "",
    fields: [
      {
        key: "taskPollIntervalMinutes",
        label: "任务检查间隔",
        type: "number",
        description: "检查新任务和审核结果的频率",
        suffix: "分钟",
        min: 1,
        step: 1,
      },
      {
        key: "videoUploadTimeoutMinutes",
        label: "单剧上传时限",
        type: "number",
        description: "整部剧上传的最长等待时间",
        suffix: "分钟",
        min: 1,
        step: 1,
      },
      {
        key: "baiduNetdiskDownloadRetryAttempts",
        label: "网盘下载重试次数",
        type: "number",
        description: "下载失败后重试，填 0 不重试",
        suffix: "次",
        min: 0,
        step: 1,
      },
    ],
  },
  {
    title: "日志",
    description: "",
    fields: [
      {
        key: "logRetentionDays",
        label: "日志保留天数",
        type: "number",
        description: "自动清理超过保留天数的日志",
        suffix: "天",
        min: 1,
        step: 1,
      },
    ],
  },
];

export function PinduoduoDramaConfigurationPage() {
  const [sourceAction, setSourceAction] = useState<"refresh" | "repair" | "import" | null>(null);
  const [importSummary, setImportSummary] = useState("");
  const {
    config,
    discardChanges,
    hasChanges,
    loading,
    persistConfig,
    updateConfig,
  } = usePlatformConfig<PinduoduoDramaConfig, PinduoduoDramaConfigResult>({
    emptyConfig,
    getConfig: () => pinduoduoDramaService.getConfig(),
    saveConfig: (nextConfig) => pinduoduoDramaService.saveConfig(nextConfig),
  });

  const testBrowserPath = async () => {
    try {
      const result = await pinduoduoDramaService.testBrowserPath(config.browserExecutablePath);
      if (result.ok) {
        toast.success("浏览器路径测试通过", { description: result.message });
      } else {
        toast.error("浏览器路径测试失败", { description: result.message });
      }
    } catch (error) {
      toast.error("浏览器路径测试失败", {
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const runSourceAction = async (action: "refresh" | "repair") => {
    setSourceAction(action);
    try {
      if (action === "refresh") {
        const result = await pinduoduoDramaService.refreshSource();
        toast.success("飞书链接已更新", { description: `两张表共 ${result.count} 个剧名` });
      } else {
        await pinduoduoDramaService.repairTaskResources();
        toast.success("任务链接已补齐", { description: "未匹配或冲突的剧目请查看日志" });
      }
    } catch (error) {
      toast.error(action === "refresh" ? "刷新缓存失败" : "补齐任务失败", { description: error instanceof Error ? error.message : String(error) });
    } finally { setSourceAction(null); }
  };

  const importSourceCsv = async () => {
    setSourceAction("import");
    try {
      const result = await pinduoduoDramaService.importSourceCsv();
      if (!result) return;
      const summary = `本次导入 ${result.count} 部，本地共 ${result.total} 部；跳过 ${result.skipped} 行空白或无效链接。`;
      setImportSummary(summary + (result.conflicts.length ? ` 同名链接冲突 ${result.conflicts.length} 部：${result.conflicts.join("、")}。请修正 CSV 后重新导入，冲突剧目暂不可使用。` : ""));
      toast.success("全集链接已导入", { description: summary });
    } catch (error) {
      toast.error("导入失败", { description: error instanceof Error ? error.message : String(error) });
    } finally { setSourceAction(null); }
  };

  return (
    <ConfigurationPageFrame
      hasChanges={hasChanges}
      loading={loading}
      title="拼多多配置"
      onDiscard={discardChanges}
      onSave={persistConfig}
    >
      {sections.map((section) => (
        <ConfigSection
          key={section.title}
          config={config}
          fields={section.fields}
          section={section}
          footer={
            section.title === "浏览器" ? (
              <Button disabled={loading} onClick={() => void testBrowserPath()} variant="outline">
                测试浏览器路径
              </Button>
            ) : section.title === "全集链接" ? (
              <div className="flex flex-wrap items-center gap-2">
                <Button disabled={loading || hasChanges || sourceAction !== null} variant="outline" onClick={() => void importSourceCsv()}>
                  {sourceAction === "import" ? "导入中…" : "导入 CSV"}
                </Button>
                <Button disabled={loading || hasChanges || sourceAction !== null} variant="outline" onClick={() => void runSourceAction("refresh")}>
                  {sourceAction === "refresh" ? "更新中…" : "更新飞书链接"}
                </Button>
                <Button disabled={loading || hasChanges || sourceAction !== null} variant="outline" onClick={() => void runSourceAction("repair")}>
                  {sourceAction === "repair" ? "补齐中…" : "补齐任务链接"}
                </Button>
                <span className="text-xs text-muted-foreground">{hasChanges ? "请先保存配置" : "补齐任务链接前，请先停止拼多多服务"}</span>
                <p className="w-full text-xs text-muted-foreground">CSV 可同时选择两张表。再次导入更新同名剧，其他剧目保留。</p>
                {importSummary && <p role="status" className="w-full break-words text-sm">{importSummary}</p>}
              </div>
            ) : undefined
          }
          onChange={updateConfig}
        />
      ))}
    </ConfigurationPageFrame>
  );
}
