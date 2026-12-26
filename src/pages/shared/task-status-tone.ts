import type { StatusTone } from "@/components/ui/status-tag";

export function taskStatusTone(status: string): StatusTone {
  switch (status) {
    case "complete":
    case "completed":
    case "success":
      return "success";
    case "failed":
    case "interrupted":
      return "error";
    case "running":
    case "processing":
    case "downloading":
    case "uploading":
    case "inspecting":
      return "active";
    case "waiting":
    case "queued":
      return "waiting";
    case "pausing":
    case "paused":
      return "paused";
    default:
      return "neutral";
  }
}
