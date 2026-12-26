import { useEffect, useState, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { WorkspacePageActivity } from "@/components/workspace-toolbar";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { YoutubeCreateTaskPage } from "./create-task";
import { youtubeCreateTaskDialogHandle } from "./create-task-dialog-handle";

export function YoutubeCreateTaskDialog({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const { pathname } = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    if (pathname === "/youtube-drama/create") {
      setOpen(true);
      navigate("/youtube-drama/service", { replace: true });
    }
  }, [pathname, navigate]);
  return (
    <>
      {children}
      <Dialog
        handle={youtubeCreateTaskDialogHandle}
        open={open}
        onOpenChange={(next) => {
          if (!busy) setOpen(next);
        }}
      >
        <DialogContent className="youtube-theme flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl">
          <DialogHeader className="shrink-0 border-b p-5 pr-12 text-left">
            <DialogTitle>添加任务</DialogTitle>
            <DialogDescription className="sr-only">
              填写剧目素材和上传设置，加入 YouTube 任务队列
            </DialogDescription>
          </DialogHeader>
          <div className="min-h-0 flex-1 overflow-y-auto select-text">
            <WorkspacePageActivity active={open}>
              <YoutubeCreateTaskPage
                embedded
                onCancel={() => setOpen(false)}
                onCreated={() => {
                  setOpen(false);
                  window.dispatchEvent(new Event("youtube:tasks-changed"));
                }}
                onBusyChange={setBusy}
              />
            </WorkspacePageActivity>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
