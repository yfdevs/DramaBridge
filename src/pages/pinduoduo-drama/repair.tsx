import { Button } from "@/components/ui/button";
import { PinduoduoDramaServiceControlPage } from "./service-control";
import { pinduoduoRepairService } from "@/platforms/pinduoduo-drama/repair-service";
import { useNotification } from "@/hooks/use-notification";
import { useState } from "react";

export function PinduoduoRepairPage() {
  const [error, setError] = useState("");
  useNotification(error, "error", "打开改剧表失败");
  return <>
    <div className="flex items-center justify-between gap-3 px-4 pt-4">
      <p className="text-xs text-muted-foreground">服务运行时自动采集违规视频，结果保存到 Folio 改剧表。</p>
      <Button size="sm" variant="outline" onClick={() => {
        setError("");
        void pinduoduoRepairService.openTable().catch(reason => setError(reason instanceof Error ? reason.message : String(reason)));
      }}>打开改剧表</Button>
    </div>
    <PinduoduoDramaServiceControlPage />
  </>;
}
