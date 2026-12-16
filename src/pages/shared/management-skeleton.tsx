import { useLayoutEffect, useRef, useState } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { TableCell, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";

type SkeletonColumn = string | { placeholder: string; cell: string };

export function ManagementTableSkeleton({ columns }: { columns: readonly SkeletonColumn[] }) {
  const firstRow = useRef<HTMLTableRowElement>(null);
  const [rows, setRows] = useState(5);

  useLayoutEffect(() => {
    const row = firstRow.current;
    const table = row?.closest("table");
    const viewport = table?.parentElement;
    if (!row || !table || !viewport) return;

    const measure = () => {
      const height = row.getBoundingClientRect().height;
      if (!height || !viewport.clientHeight) return;
      const available = viewport.clientHeight - (table.tHead?.offsetHeight ?? 0);
      setRows(Math.max(1, Math.floor(available / height)));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, []);

  return Array.from({ length: rows }, (_, row) => (
    <TableRow key={row} ref={row === 0 ? firstRow : undefined} aria-hidden="true">
      {columns.map((column, index) => (
        <TableCell key={index} className={typeof column === "string" ? undefined : column.cell}>
          <Skeleton className={cn(
            "h-2.5 max-w-full",
            typeof column === "string" ? column : column.placeholder,
            index === 0 && row % 2 === 1 && "opacity-75",
          )} />
        </TableCell>
      ))}
    </TableRow>
  ));
}

export function ManagementListSkeleton({ label, rows = 5 }: {
  label: string;
  rows?: number;
}) {
  return (
    <div role="status" aria-label={label} className="min-w-0 divide-y divide-border/50">
      {Array.from({ length: rows }, (_, row) => (
        <div key={row} aria-hidden="true" className="flex items-center gap-3 py-2.5">
          <div className="min-w-0 flex-1 space-y-1.5">
            <Skeleton className={cn("h-2.5", row % 2 === 0 ? "w-2/5 max-w-40" : "w-1/3 max-w-32")} />
            <Skeleton className="h-2 w-1/4 max-w-24 opacity-75" />
          </div>
          <Skeleton className="h-4 w-12 shrink-0 rounded-full" />
        </div>
      ))}
    </div>
  );
}

export function ManagementStatusSkeleton({ label }: { label: string }) {
  return (
    <div role="status" aria-label={label} className="flex h-4 items-center gap-4">
      <Skeleton className="h-2.5 w-20" aria-hidden="true" />
      <Skeleton className="h-2.5 w-28" aria-hidden="true" />
      <Skeleton className="hidden h-2.5 w-16 sm:block" aria-hidden="true" />
    </div>
  );
}
