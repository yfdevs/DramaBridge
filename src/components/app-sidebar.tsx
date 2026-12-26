import { McpIcon } from "@/components/mcp-icon";
import studioIcon from "@/assets/dagouxiong.svg";
import videoIcon from "@/assets/video-processing.svg";
import jianyingIcon from "@/assets/platform-icons/jianying.png";
import { OverflowText } from "@/components/ui/overflow-text";
import { useEffect, useState, type ComponentProps } from "react";
import { NavLink, useLocation, useNavigate } from "react-router-dom";
import {
  SettingsIcon as Cog,
  GitBranchIcon as GitBranch,
  RefreshIcon as Refresh,
} from "@/components/ui/solar-icons";
import { version as bundledVersion } from "../../package.json";
import { clickUpdateVersion } from "@/lib/update-source-access";
import {
  getAppUpdateStatus,
  onAppUpdateChanged,
  type AppUpdateStatus,
} from "@/platforms/app-runtime/service";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarGroupContent,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar";
import {
  defaultRoute,
  globalConfigRoute,
  isAppRoute,
  platformContextRoute,
  platformForPath,
  platformNavigation,
  toolNavigation,
  returnRouteFromLocationState,
  routePath,
} from "@/config/navigation";
import { formatRuntimeDuration, useAppRuntime } from "@/platforms/app-runtime/context";

export function AppSidebar(props: ComponentProps<typeof Sidebar>) {
  const location = useLocation();
  const navigate = useNavigate();
  const path = location.pathname.replace(/^\/+/, "");
  const route = isAppRoute(path) ? path : defaultRoute;
  const platform = platformForPath(platformContextRoute(route, location.state));
  const toolContext = platformContextRoute(route, location.state).startsWith("tools/");
  const { entries, now } = useAppRuntime();
  const [updateStatus, setUpdateStatus] = useState<AppUpdateStatus | null>(null);
  useEffect(() => {
    let disposed = false;
    void getAppUpdateStatus()
      .then((status) => {
        if (!disposed) setUpdateStatus(status);
      })
      .catch(() => undefined);
    const unsubscribe = onAppUpdateChanged((status) => {
      if (!disposed) setUpdateStatus(status);
    });
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, []);
  const hasUpdate = Boolean(
    updateStatus &&
    ["available", "downloading", "downloaded", "installing"].includes(updateStatus.state),
  );
  const version =
    updateStatus?.currentVersion ?? entries[platform.id]?.result?.appVersion ?? bundledVersion;
  const returnRoute = route.startsWith("app/")
    ? returnRouteFromLocationState(location.state)
    : route;
  return (
    <Sidebar collapsible="none" className="shrink-0 border-none" {...props}>
      <SidebarContent className="app-sidebar-content gap-0">
        <SidebarGroup className="p-0">
          <SidebarGroupContent>
            <SidebarMenu className="gap-0.5">
              {platformNavigation.map((item) => {
                const active = platform.id === item.id;
                const entry = entries[item.id];
                const running = entry?.result?.platform.running;
                return (
                  <SidebarMenuItem key={item.id}>
                    <SidebarMenuButton
                      isActive={active && !toolContext && !route.startsWith("app/")}
                      render={<NavLink to={routePath(item.serviceRoute)} />}
                      className="platform-menu-row h-8 gap-2 rounded-md px-3"
                    >
                      <img
                        className="platform-menu-icon"
                        src={item.logoSrc}
                        alt=""
                        aria-hidden="true"
                        draggable={false}
                        width={16}
                        height={16}
                      />
                      <OverflowText as="span" className="min-w-0 flex-1 truncate text-[13px]">
                        {item.title}
                      </OverflowText>
                      {running && (
                        <span
                          className="flex shrink-0 items-center gap-1.5 text-xs font-normal text-muted-foreground"
                          title="运行中"
                        >
                          <span className="sr-only">运行中，已运行</span>
                          <span className="tabular-nums">
                            {formatRuntimeDuration(entry.result?.platform.startedAt, now)}
                          </span>
                        </span>
                      )}
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                );
              })}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
        <SidebarGroup className="mt-4 border-t p-0 pt-2">
          <SidebarGroupLabel className="h-7 px-3 text-[11px]">工具</SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu className="gap-0.5">
              {toolNavigation.map((item) => (
                <SidebarMenuItem key={item.route}>
                  <SidebarMenuButton
                    isActive={route === item.route}
                    render={<NavLink to={routePath(item.route)} />}
                    className="platform-menu-row h-8 gap-2 rounded-md px-3"
                  >
                    {item.route === "tools/video-separation" ? (
                      <span aria-hidden="true" className="platform-menu-icon bg-current"
                        style={{ mask: `url("${videoIcon}") center / contain no-repeat` }} />
                    ) : (
                      <img
                        src={item.route === "tools/jianying" ? jianyingIcon : studioIcon}
                        className="platform-menu-icon"
                        alt=""
                        aria-hidden="true"
                        width={16}
                        height={16}
                        draggable={false}
                      />
                    )}
                    <span className="text-[13px]">{item.title}</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              ))}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter className="p-3">
        <div className="flex h-7 items-center justify-between gap-1">
          <Button
            variant="ghost"
            size="sm"
            className="app-chrome-control h-7 min-w-0 justify-start gap-1.5 rounded-md px-1.5 text-xs font-normal"
            aria-current={route === "app/updates" ? "page" : undefined}
            aria-label={`版本与更新：v${version ?? "—"}${hasUpdate ? "，有可用更新" : ""}`}
            onClick={() => {
              clickUpdateVersion();
              navigate(routePath("app/updates"), { state: { returnRoute } });
            }}
          >
            <span className="relative flex size-4 shrink-0 items-center justify-center">
              {hasUpdate ? <Refresh className="size-3.5" /> : <GitBranch className="size-3.5" />}
              {hasUpdate && (
                <span
                  aria-hidden="true"
                  className="absolute -right-0.5 -top-0.5 size-1.5 rounded-full bg-emerald-500 ring-2 ring-sidebar"
                />
              )}
            </span>
            <OverflowText as="span" className="truncate tabular-nums">
              v{version ?? "—"}
            </OverflowText>
          </Button>
          <div
            className="flex shrink-0 items-center gap-0.5"
            role="group"
            aria-label="工作空间工具"
          >
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="app-chrome-control size-7 rounded-md aria-current:bg-sidebar-accent"
                    aria-label="MCP 服务"
                    aria-current={route === "app/mcp" ? "page" : undefined}
                    onClick={() => navigate(routePath("app/mcp"), { state: { returnRoute } })}
                  />
                }
              >
                <McpIcon className="size-4" />
              </TooltipTrigger>
              <TooltipContent>MCP 服务</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="app-chrome-control size-7 rounded-md"
                    aria-current={route === globalConfigRoute ? "page" : undefined}
                    aria-label="全局配置"
                    onClick={() => {
                      navigate(routePath(globalConfigRoute), {
                        state: {
                          returnRoute,
                        },
                      });
                    }}
                  />
                }
              >
                <Cog className="size-3.5" />
              </TooltipTrigger>
              <TooltipContent>全局设置</TooltipContent>
            </Tooltip>
          </div>
        </div>
      </SidebarFooter>
    </Sidebar>
  );
}
