import { Separator } from "@/components/ui/separator";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { WorkspaceActionHost, WorkspaceNavigationHost } from "@/components/workspace-toolbar";
import { NavLink, useLocation } from "react-router-dom";
import { cn } from "@/lib/utils";
import {
  defaultRoute,
  isAppRoute,
  navigationGroups,
  platformForPath,
  routePath,
  toolNavigation,
} from "@/config/navigation";

export function AppWorkspaceHeader() {
  const location = useLocation();
  const path = location.pathname.replace(/^\/+/, "");
  const route = isAppRoute(path) ? path : defaultRoute;
  const platform = platformForPath(route);
  const pages = navigationGroups.find((group) => group.title === platform.title)?.items ?? [];
  const tool = toolNavigation.find((item) => item.route === route);
  if (route === "app/updates" || route === "app/mcp") return null;
  return (
    <header
      className={cn(
        "workspace-header flex shrink-0 items-center gap-2 bg-sidebar font-workspace [&_[data-slot=button]]:text-xs",
        route === "app/config" && "@container flex-wrap",
      )}
    >
      {!route.startsWith("app/") && !tool && (
        <div className="min-w-0 overflow-x-auto">
          <Tabs value={route}>
            <TabsList aria-label="当前平台页面" activateOnFocus={false}>
              {pages.map((page) => (
                <TabsTrigger
                  key={page.route}
                  value={page.route}
                  nativeButton={false}
                  render={<NavLink to={routePath(page.route)} />}
                >
                  {page.title}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        </div>
      )}
      {(route === "tools/jianying" || route === "tools/video-separation") && (
        <WorkspaceNavigationHost />
      )}
      {route === "tools/video-separation" && (
        <Separator orientation="vertical" className="mx-2 h-5 data-vertical:self-center" />
      )}
      <WorkspaceActionHost fullWidth={route === "tools/video-separation"} />
    </header>
  );
}
