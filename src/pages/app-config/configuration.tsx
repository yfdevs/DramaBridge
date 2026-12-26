import { ExternalLinkIcon as ExternalLink } from "@/components/ui/solar-icons";
import { useState, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { toast } from "@/components/ui/notifications";

import { Button } from "@/components/ui/button";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { returnRouteFromLocationState, routePath } from "@/config/navigation";
import {
  ConfigSection,
  ConfigPanelSection,
  ConfigurationPageFrame,
  type ConfigSectionDefinition,
  usePlatformConfig,
} from "@/pages/shared/configuration-page";
import { globalAppConfigService, type AppTheme, type GlobalAppConfig } from "@/platforms/app-config/service";
import { ExternalApiConfiguration } from "./external-api";
import { FeishuConfiguration } from "./feishu";
import { cn } from "@/lib/utils";

const emptyConfig: GlobalAppConfig = {
  backendBaseUrl: "http://180.184.76.232:19090",
  backendUsername: "",
  backendPassword: "",
  collectionBaseUrl: "http://180.184.103.133:9091",
  collectionUsername: "",
  collectionPassword: "",
  theme: "system",
  aiApiKey: "",
  aiBaseURL: "https://ark.cn-beijing.volces.com/api/v3",
  aiModel: "doubao-seed-2-0-pro-260215",
  aiImageModel: "doubao-seedream-5-0-flash-260915",
  aiCoverGenerationRetryAttempts: "3",
  aiPosterFallbackEnabled: true,
  baiduNetdiskDownloadTimeoutMinutes: "60",
  baiduNetdiskAutoConnectOnStartup: true,
  runDataRoot: "",
  localMaterialRoot: "",
  dagouxiongInstallDir: "",
};

const sections = {
  backend: {
    title: "任务服务",
    description: "百度转存与拼多多共用，使用米苏账号登录",
    fields: [
      { key: "backendBaseUrl", label: "服务地址", type: "url" },
      { key: "backendUsername", label: "登录账号" },
      { key: "backendPassword", label: "登录密码", type: "password", description: "加密保存在本机" },
    ],
  },
  collection: {
    title: "采集服务",
    description: "各平台共用，用于上报剧目列表和播放量。请填写采集管理端账号。",
    fields: [
      { key: "collectionBaseUrl", label: "采集服务地址", type: "url" },
      { key: "collectionUsername", label: "管理端账号" },
      { key: "collectionPassword", label: "管理端密码", type: "password", description: "加密保存在本机" },
    ],
  },
  storage: {
    title: "文件存储",
    description: "两个目录须位于同一磁盘。保存后各平台共用这些目录，留空时已有平台可能沿用原目录",
    fields: [
      {
        key: "runDataRoot",
        label: "运行数据目录",
        description: "存放登录信息、日志和缓存",
        directory: true,
      },
      {
        key: "localMaterialRoot",
        label: "素材目录",
        description: "按剧名存放视频、封面和权属材料",
        directory: true,
      },
    ],
  },
  dagouxiong: {
    title: "大狗熊工作台",
    description: "生成工作台视频时，若大狗熊未配置密钥且双方都使用火山方舟官方接口，将自动把全局 AI 服务密钥加密保存到大狗熊。已有密钥不会被覆盖。",
    fields: [
      {
        key: "dagouxiongInstallDir",
        label: "安装目录",
        description: "选择包含 app 文件夹的安装根目录，程序会从 app/runtime/electron.exe 启动",
        placeholder: "请选择大狗熊安装目录",
        directory: true,
      },
    ],
  },
  baidu: {
    title: "百度网盘",
    description: "",
    fields: [
      {
        kind: "switch",
        key: "baiduNetdiskAutoConnectOnStartup",
        label: "自动启动百度网盘",
        description: "默认开启，随本应用启动并连接网盘，必要时会重启网盘。关闭后可手动连接。保存后下次启动生效。",
        activeLabel: "已开启",
        inactiveLabel: "已关闭",
      },
      {
        key: "baiduNetdiskDownloadTimeoutMinutes",
        label: "下载时限",
        description: "单个资源下载超时后，任务失败",
        type: "number",
        suffix: "分钟",
        min: 1,
      },
    ],
  },
  ai: {
    title: "AI 服务",
    description: "各平台共用的识图和封面生成服务",
    fields: [
      {
        key: "aiBaseURL",
        label: "接口地址",
        description: "服务商提供的 OpenAI 兼容地址",
        type: "url",
      },
      {
        key: "aiApiKey",
        label: "API 密钥",
        description: "密钥加密保存在本机",
        type: "password",
      },
      {
        key: "aiModel",
        label: "图文识别模型",
        description: "用于识图和处理文本的模型 ID",
      },
      {
        key: "aiImageModel",
        label: "封面生成模型",
        description: "支持图片生成的模型 ID",
      },
      {
        kind: "switch",
        key: "aiPosterFallbackEnabled",
        label: "自动补全封面",
        description: "缺少封面时，可参考横图生成竖封面。有第一集时，有简介抽 3 帧，无简介抽 5 帧",
        activeLabel: "已开启",
        inactiveLabel: "已关闭",
      },
      {
        key: "aiCoverGenerationRetryAttempts",
        label: "封面生成重试次数",
        description: "填 0 时，生成失败后不重试",
        type: "number",
        suffix: "次",
        min: 0,
        max: 10,
      },
    ],
  },
} satisfies Record<string, ConfigSectionDefinition<GlobalAppConfig>>;

const themeOptions = [
  { value: "system", label: "跟随系统", previews: ["light", "dark"] },
  { value: "light", label: "浅色", previews: ["light"] },
  { value: "dark", label: "深色", previews: ["dark"] },
] as const;

function ThemeConfiguration({
  theme,
  disabled,
  onChange,
}: {
  theme: AppTheme;
  disabled: boolean;
  onChange: (theme: AppTheme) => void;
}) {
  return (
    <ConfigPanelSection title="外观与主题" description="保存后生效">
      <RadioGroup
        aria-label="界面主题"
        aria-description="保存后生效"
        className="max-w-[25rem] grid-cols-[repeat(auto-fit,minmax(min(100%,5.5rem),1fr))] gap-3"
        disabled={disabled}
        value={theme}
        onValueChange={(value) => {
          if (value === "system" || value === "light" || value === "dark") onChange(value);
        }}
      >
        {themeOptions.map((option) => (
          <label key={option.value} className="block cursor-pointer rounded-sm has-[[data-disabled]]:cursor-not-allowed has-[[data-disabled]]:opacity-60 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ring">
            <span className="flex h-12 overflow-hidden rounded-sm border border-black/10 bg-white dark:border-white/15" aria-hidden="true">
              {option.previews.map((preview) => (
                <span
                  key={preview}
                  className={cn(
                    "grid min-w-0 flex-1 grid-cols-[24%_1fr]",
                    preview === "dark" ? "bg-neutral-900 text-white" : "bg-white text-black",
                  )}
                >
                  <span className="flex min-w-0 flex-col gap-[3px] border-r border-current/10 bg-current/5 px-1 py-[7px]">
                    <span className="size-[5px] rounded-[1px] bg-current/35" />
                    <span className="h-0.5 w-full rounded-full bg-current/20" />
                    <span className="h-0.5 w-2/3 rounded-full bg-current/15" />
                  </span>
                  <span className="flex min-w-0 flex-col gap-1 px-1.5 py-[7px]">
                    <span className="h-[3px] w-1/2 rounded-full bg-current/40" />
                    <span className="h-2.5 rounded-[2px] border border-current/10 bg-current/5" />
                    <span className="h-2.5 rounded-[2px] border border-current/10 bg-current/5" />
                  </span>
                </span>
              ))}
            </span>
            <span className="flex items-center justify-between gap-1.5 pt-1.5 text-xs">
              {option.label}
              <RadioGroupItem value={option.value} className="size-3.5" />
            </span>
          </label>
        ))}
      </RadioGroup>
    </ConfigPanelSection>
  );
}

function ConfigurationCategory({ title, children }: {
  title: string;
  children: ReactNode;
}) {
  return (
    <section aria-label={title} className="space-y-2 not-first:border-t not-first:border-border/60 not-first:pt-3">
      <h2 className="text-sm font-medium">{title}</h2>
      <div className="grid gap-3.5">{children}</div>
    </section>
  );
}

const globalConfigurationStyles = cn(
  "[&_[data-slot=field-content]]:min-w-0 [&_[data-slot=field-content]]:gap-1",
  "[&_[data-slot=field-description]]:mt-0 [&_[data-slot=field-description]]:text-xs [&_[data-slot=field-description]]:leading-[1.55]",
  "[&_[data-slot=config-section-footer]:not(:empty)]:mt-1 [&_[data-slot=config-section-footer]:not(:empty)]:border-t [&_[data-slot=config-section-footer]:not(:empty)]:border-border/60 [&_[data-slot=config-section-footer]:not(:empty)]:pt-2",
);

export function GlobalConfigurationPage() {
  const [defaultDirectories, setDefaultDirectories] = useState<
    Pick<GlobalAppConfig, "runDataRoot" | "localMaterialRoot">
  >({ runDataRoot: "", localMaterialRoot: "" });
  const location = useLocation();
  const navigate = useNavigate();
  const [testing, setTesting] = useState(false);
  const [testingVision, setTestingVision] = useState(false);
  const [visionMessage, setVisionMessage] = useState("");
  const testLocalVision = async () => {
    setTestingVision(true);
    setVisionMessage("");
    try {
      const { elapsedMs } = await globalAppConfigService.testLocalVision();
      setVisionMessage(`测试通过。素材分类可用，已读出剧名“山海之间”，耗时 ${(elapsedMs / 1000).toFixed(1)} 秒。`);
    } catch (error) {
      setVisionMessage(`测试失败。 ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setTestingVision(false);
    }
  };
  const returnRoute = returnRouteFromLocationState(location.state);
  const configState = usePlatformConfig({
    emptyConfig,
    getConfig: () => globalAppConfigService.getConfig(),
    saveConfig: (config: GlobalAppConfig) => globalAppConfigService.saveConfig(config),
    onApplyResult: (result) => {
      setDefaultDirectories(result.defaultDirectories);
    },
  });
  const testConnection = async () => {
    setTesting(true);
    try {
      const result = await globalAppConfigService.testConfig(configState.config);
      toast.success("AI 服务连接成功", {
        description: `${result.model}，${result.latencyMs} ms，${result.responseText}`,
      });
    } catch (error) {
      toast.error("AI 服务连接失败", {
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setTesting(false);
    }
  };

  const selectDirectory = async (key: keyof GlobalAppConfig) => {
    if (key !== "runDataRoot" && key !== "localMaterialRoot" && key !== "dagouxiongInstallDir") return;

    try {
      const selected = await globalAppConfigService.selectDirectory(key, configState.config[key]);
      if (selected) configState.updateConfig(key, selected);
    } catch (error) {
      toast.error("目录选择失败", {
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const renderSection = (key: keyof typeof sections) => {
    const section: ConfigSectionDefinition<GlobalAppConfig> = sections[key];
    return (
      <ConfigSection
        config={configState.config}
        fields={section.fields.map((field) =>
          field.key === "runDataRoot" || field.key === "localMaterialRoot"
            ? { ...field, placeholder: defaultDirectories[field.key] }
            : field,
        )}
        footer={
          key === "ai" ? (
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                className="w-fit"
                onClick={() => {
                  void globalAppConfigService.openArkApiKeyPage();
                }}
                size="sm"
                variant="ghost"
              >
                <ExternalLink aria-hidden="true" className="size-3.5" data-icon="inline-start" />
                <span className="leading-none">获取火山方舟密钥</span>
              </Button>
              <Button
                className="w-fit"
                disabled={configState.loading || testing}
                onClick={() => {
                  void testConnection();
                }}
                size="sm"
                variant="outline"
              >
                {testing ? "连接中…" : "测试连接"}
              </Button>
            </div>
          ) : undefined
        }
        section={section}
        onChange={configState.updateConfig}
        onSelectDirectory={selectDirectory}
      />
    );
  };

  return (
    <ConfigurationPageFrame
      className={globalConfigurationStyles}
      hasChanges={configState.hasChanges}
      loading={configState.loading}
      title="全局配置"
      onClose={() => {
        void navigate(routePath(returnRoute));
      }}
      onDiscard={configState.discardChanges}
      onSave={configState.persistConfig}
    >
      <ConfigurationCategory title="基础设置">
        <ThemeConfiguration
          theme={configState.config.theme}
          disabled={configState.loading}
          onChange={(theme) => configState.updateConfig("theme", theme)}
        />
      </ConfigurationCategory>
      <ConfigurationCategory title="文件与网盘">
        {renderSection("storage")}
        {renderSection("baidu")}
        {renderSection("dagouxiong")}
      </ConfigurationCategory>
      <ConfigurationCategory title="AI 与图片识别">
        <ConfigPanelSection title="本地图片识别" description="">
          <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
            <p className="text-xs leading-relaxed text-muted-foreground">使用内置样例，检查素材分类和剧名识别是否正常</p>
            <Button className="shrink-0" type="button" size="sm" variant="outline" disabled={configState.loading || testingVision} onClick={testLocalVision}>
              {testingVision ? "正在测试…" : "测试识别"}
            </Button>
          </div>
          <p role="status" aria-live="polite" className="break-words text-sm leading-relaxed empty:hidden">{visionMessage}</p>
        </ConfigPanelSection>
        {renderSection("ai")}
      </ConfigurationCategory>
      <ConfigurationCategory title="服务与接口">
        <ConfigSection config={configState.config} section={sections.backend} fields={sections.backend.fields} onChange={configState.updateConfig} />
        {renderSection("collection")}
        <ExternalApiConfiguration />
        <FeishuConfiguration />
      </ConfigurationCategory>
    </ConfigurationPageFrame>
  );
}
