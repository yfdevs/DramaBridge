import type { YoutubeTask } from "@/platforms/youtube-drama/service";
import { YoutubeTaskFailurePanel } from "./task-failure-panel";

export function YoutubeWebTaskFailure({ task }: { task: YoutubeTask }) {
  if (task.status !== "failed") return null;
  return (
    <div className="py-2"><YoutubeTaskFailurePanel task={task} compact /></div>
  );
}
