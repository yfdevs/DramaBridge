import { Button } from "@/components/ui/button";
import { DialogTrigger } from "@/components/ui/dialog";
import { youtubeCreateTaskDialogHandle } from "./create-task-dialog-handle";

export function YoutubeAddTaskButton({ className }: { className?: string }) {
  return (
    <DialogTrigger
      handle={youtubeCreateTaskDialogHandle}
      render={<Button size="sm" className={className} />}
    >
      添加任务
    </DialogTrigger>
  );
}
