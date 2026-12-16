import { createRoot } from "react-dom/client";
import { useEffect } from "react";
import {
  HashRouter,
  Navigate,
  Route,
  Routes,
  useLocation,
  useNavigate,
} from "react-router-dom";
import { Toaster } from "@/components/ui/notifications";
import { MoonIcon, SunIcon } from "@/components/ui/solar-icons";

import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import {
  WorkspaceToolbarProvider,
  WorkspaceActionHost,
  WorkspacePageActivity,
} from "@/components/workspace-toolbar";
import { YoutubeWorkspacePage } from "@/pages/youtube-drama/workspace";
import { YoutubeCreateTaskDrawer } from "@/pages/youtube-drama/create-task-drawer";
import { YoutubeAddTaskButton } from "@/pages/youtube-drama/add-task-button";
import { YoutubeAccountsPage } from "@/pages/youtube-drama/accounts";
import { useYoutubeWebTheme } from "@/platforms/youtube-drama/web-theme";
import "./index.css";

const navigation = [
  { route: "service", label: "任务" },
  { route: "accounts", label: "账号" },
];

function WebNavigation() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const active = pathname.startsWith("/youtube-drama/accounts") ? "accounts" : "service";
  return (
    <Tabs
      value={active}
      onValueChange={(value) => navigate(`/youtube-drama/${value}`)}
      className="shrink-0"
    >
      <TabsList aria-label="YouTube 页面" activateOnFocus={false}>
        {navigation.map(({ route, label }) => (
          <TabsTrigger
            key={route}
            value={route}
            className="px-3 transition-colors duration-250 ease-out"
          >
            {label}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
}

function WebRouteBehavior() {
  const { pathname } = useLocation();
  useEffect(() => {
    window.scrollTo({ top: 0, behavior: "instant" });
    if (!document.querySelector('[data-slot="drawer-popup"]')) {
      document.getElementById("youtube-web-content")?.focus({ preventScroll: true });
    }
  }, [pathname]);
  return null;
}

export function YoutubeWebApp() {
  const { dark, toggleTheme } = useYoutubeWebTheme();
  const themeLabel = dark ? "切换浅色主题" : "切换深色主题";
  return (
    <HashRouter>
      <WebRouteBehavior />
      <TooltipProvider delay={120}>
        <WorkspaceToolbarProvider>
          <YoutubeCreateTaskDrawer>
            <div className="youtube-theme flex min-h-svh min-w-0 flex-col bg-background text-foreground">
              <div className="flex min-w-0 flex-1 flex-col">
                <header className="sticky top-0 z-20 border-b bg-background">
                  <div className="mx-auto flex h-14 w-full max-w-[1440px] items-center gap-3 px-2.5 sm:gap-4">
                    <WebNavigation />
                    <div className="ml-auto flex shrink-0 items-center gap-2">
                      <WorkspaceActionHost />
                      <YoutubeAddTaskButton />
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <Button
                              type="button"
                              size="icon-sm"
                              variant="ghost"
                              aria-label={themeLabel}
                              onClick={toggleTheme}
                            />
                          }
                        >
                          {dark ? <SunIcon aria-hidden="true" /> : <MoonIcon aria-hidden="true" />}
                        </TooltipTrigger>
                        <TooltipContent side="bottom" align="end" sideOffset={8}>
                          {themeLabel}
                        </TooltipContent>
                      </Tooltip>
                    </div>
                  </div>
                </header>
                <a
                  href="#youtube-web-content"
                  onClick={(event) => {
                    event.preventDefault();
                    document.getElementById("youtube-web-content")?.focus();
                  }}
                  className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-background focus:p-3 focus:text-sm"
                >
                  跳至内容
                </a>
                <div
                  id="youtube-web-content"
                  className="flex h-[calc(100dvh-3.5rem-1px)] min-w-0 flex-none flex-col outline-none"
                  tabIndex={-1}
                >
                  <WorkspacePageActivity active>
                    <Routes>
                      <Route path="/youtube-drama/service" element={<YoutubeWorkspacePage />} />
                      <Route path="/youtube-drama/create" element={null} />
                      <Route path="/youtube-drama/accounts" element={<YoutubeAccountsPage />} />
                      <Route path="*" element={<Navigate to="/youtube-drama/service" replace />} />
                    </Routes>
                  </WorkspacePageActivity>
                </div>
              </div>
            </div>
          </YoutubeCreateTaskDrawer>
          <Toaster theme={dark ? "dark" : "light"} position="bottom-right" />
        </WorkspaceToolbarProvider>
      </TooltipProvider>
    </HashRouter>
  );
}

createRoot(document.getElementById("root")!).render(<YoutubeWebApp />);
