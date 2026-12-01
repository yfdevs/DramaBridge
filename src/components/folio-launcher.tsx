import { useState } from "react";
import { Button } from "@/components/ui/button";
import { GlobeIcon } from "@/components/ui/solar-icons";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useNotification } from "@/hooks/use-notification";
import { folioService } from "@/platforms/folio/service";

export function FolioLauncher() {
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState("");
  useNotification(error, "error", "无法打开 Folio 协作空间");
  const open = async () => {
    setOpening(true); setError("");
    try { await folioService.openWorkspace(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setOpening(false); }
  };
  if (!window.ipcRenderer) return null;
  return <div className="fixed right-4 bottom-4 z-40">
    <Tooltip>
      <TooltipTrigger render={<Button size="icon" variant="outline" className="size-9 rounded-full bg-background" aria-label="打开 Folio 协作空间" aria-busy={opening} disabled={opening} onClick={() => void open()} />}>
        <GlobeIcon className="size-4" />
      </TooltipTrigger>
      <TooltipContent side="left">{opening ? "正在打开…" : "在浏览器中打开 Folio 协作空间"}</TooltipContent>
    </Tooltip>
  </div>;
}
