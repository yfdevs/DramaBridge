import { useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { pinduoduoRepairService } from "@/platforms/pinduoduo-drama/repair-service";

export function RepairReplayLink({
  href,
  videoKey,
  children,
}: {
  href?: string;
  videoKey?: string;
  children: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const match = /^#replay\/(video-review-[a-f0-9-]{36}|analysis-[0-9a-f]{24})\/(\d+(?:\.\d+)?)$/.exec(href || "");
  if (!match) return <span>{children}</span>;
  async function replay() {
    if (!match) return;
    setBusy(true);
    setError("");
    try {
      await pinduoduoRepairService.replay(match[1]!, Number(match[2]), videoKey);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <Button
        size="sm"
        variant="link"
        className="h-auto px-0"
        disabled={busy}
        onClick={() => void replay()}
      >
        {busy ? "准备片段…" : children}
      </Button>
      {error && <span role="alert">{error}</span>}
    </>
  );
}
