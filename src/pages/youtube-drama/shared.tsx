import { managementContentClass } from "@/pages/shared/management-layout";
import { cn } from "@/lib/utils";
import { youtubeService, isYoutubeWeb } from "@/platforms/youtube-drama/service";
import { type ReactNode } from "react";
import { Link } from "react-router-dom";
import { Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { WorkspaceActions } from "@/components/workspace-toolbar";
import { DangerTriangleIcon as DangerTriangle, GlobeIcon } from "@/components/ui/solar-icons";
import type { YoutubeModel } from "./use-youtube-runtime";

export function YoutubePageContent({
  children,
  variant = "wide",
}: {
  children: ReactNode;
  variant?: "wide" | "form" | "accounts";
}) {
  if (variant !== "form") {
    return (
      <div className="youtube-list-content @container flex min-h-0 w-full flex-1 flex-col font-workspace text-sm [&_[data-slot=button]]:text-xs">
        {children}
      </div>
    );
  }
  if (isYoutubeWeb) {
    return (
      <div className="@container mx-auto flex w-full max-w-[1440px] flex-col p-3">
        <div className="flex min-w-0 max-w-[880px] flex-col gap-6">{children}</div>
      </div>
    );
  }
  return <div className={cn(managementContentClass, "max-w-[920px]")}>{children}</div>;
}

export function YoutubeSelect({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: { value: string; label: string; disabled?: boolean }[];
}) {
  return (
    <Select
      value={value}
      onValueChange={(value) => {
        if (value !== null) onChange(value);
      }}
      items={options}
    >
      <SelectTrigger size="sm" aria-label={label} className="w-full">
        <SelectValue />
      </SelectTrigger>
      <SelectContent className="youtube-theme">
        <SelectGroup>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value} disabled={option.disabled}>
              {option.label}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  );
}
export function YoutubeServiceActions({
  model,
  title,
  children,
}: {
  model: YoutubeModel;
  title: string;
  children?: ReactNode;
}) {
  const { status, locked, run } = model;
  const stateLabel = model.loading
    ? "连接中…"
    : status.installing
      ? "准备依赖中"
      : status.starting
        ? "启动中…"
        : status.running
          ? "服务运行中"
          : "服务已停止";
  return (
    <WorkspaceActions label="YouTube 操作">
      <span className="sr-only">{title}</span>
      <span className="sr-only" role="status" aria-live="polite">
        {stateLabel}
      </span>
      {children}
      {!isYoutubeWeb ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="outline"
                size="icon-sm"
                aria-label="在浏览器中打开"
                disabled={locked}
                onClick={() => void run(() => youtubeService.openWeb())}
              />
            }
          >
            <GlobeIcon aria-hidden="true" />
          </TooltipTrigger>
          <TooltipContent side="bottom" align="end" sideOffset={8}>
            在浏览器中打开
          </TooltipContent>
        </Tooltip>
      ) : null}
      {!isYoutubeWeb && (
        <Button
          size="sm"
          variant={status.running ? "outline" : "default"}
          disabled={locked || model.loading}
          onClick={() => void run(status.running ? youtubeService.stop : youtubeService.start)}
        >
          {status.installing
            ? "准备环境…"
            : status.starting
              ? "启动中…"
              : status.running
                ? "停止服务"
                : "启动服务"}
        </Button>
      )}
    </WorkspaceActions>
  );
}

export function YoutubeServiceRequired({ model }: { model: YoutubeModel }) {
  return !model.status.running && !model.loading ? (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-md bg-muted px-3 py-3 text-sm">
      <p>
        服务未启动，仍可查看任务和账号。处理任务或新增授权需启动服务
      </p>
      {!isYoutubeWeb && (
        <Button size="sm" variant="outline" nativeButton={false} render={<Link to="/youtube-drama/config" />}>
          配置环境
        </Button>
      )}
    </div>
  ) : null;
}
export function YoutubeEnvironmentWarning({ model }: { model: YoutubeModel }) {
  const environment = model.environment;
  return model.status.running && environment && !environment.ready ? (
    <div
      role="status"
      className="flex flex-wrap items-start gap-2.5 rounded-md bg-[var(--youtube-warning-bg)] px-3 py-3 text-sm leading-6 text-[var(--youtube-warning-text)]"
    >
      <DangerTriangle aria-hidden="true" className="mt-1 size-4 shrink-0" />
      <div className="min-w-0 flex-1">
        <p className="font-medium">环境未就绪</p>
        <p>
          Python {environment.python}
          {!environment.compatible && "，需要 3.10 以上版本"}
          {isYoutubeWeb ? "，请在桌面端检查运行环境" : "，请检查运行环境"}
        </p>
      </div>
      {!isYoutubeWeb && (
        <Button
          size="sm"
          variant="outline"
          className="h-7 shrink-0 text-xs"
          nativeButton={false} render={<Link to="/youtube-drama/config" />}
        >
          配置环境
        </Button>
      )}
    </div>
  ) : null;
}
