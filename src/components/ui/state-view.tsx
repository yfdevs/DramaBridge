import type { ReactNode } from "react";
import { cn } from "cn";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "./empty";
import { StateArtwork, type StateVariant } from "./state-artwork";

type StateViewProps = {
  variant?: StateVariant;
  size?: "default" | "compact" | "inline";
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
};

export function StateView({ variant = "empty", size = "default", title, description, action, className }: StateViewProps) {
  const inline = size === "inline";
  return (
    <Empty
      data-state-view={variant}
      aria-busy={variant === "loading" || undefined}
      className={cn(
        "gap-4 border-none px-4 py-5 whitespace-normal",
        size === "compact" && "gap-2 py-3",
        inline && "flex-row justify-start gap-2 px-3 py-2 text-left",
        className,
      )}
    >
      <EmptyHeader role="status" className={cn("w-full gap-1", inline && "min-w-0 max-w-none flex-1 flex-row gap-2")}>
        <EmptyMedia className={cn("mb-0 text-primary", size === "default" && "mb-2", size === "compact" && "[&>.db-state-artwork]:[zoom:0.625]")}>
          <StateArtwork variant={variant} inline={inline} />
        </EmptyMedia>
        <div className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
          <EmptyTitle className={inline ? "text-xs" : size === "default" ? "text-base font-semibold" : undefined}>{title}</EmptyTitle>
          {description && <EmptyDescription className={size === "default" ? "text-sm leading-6" : "text-xs leading-5"}>{description}</EmptyDescription>}
        </div>
      </EmptyHeader>
      {action && <EmptyContent className={inline ? "w-auto" : undefined}>{action}</EmptyContent>}
    </Empty>
  );
}
