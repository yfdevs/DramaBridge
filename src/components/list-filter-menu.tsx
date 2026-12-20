import { UndoIcon } from "@/components/ui/solar-icons";
import { Button } from "@/components/ui/button";
import { BasicSelect } from "@/components/ui/basic-select";

type ListFilterGroup = {
  key: string;
  label: string;
  value: string;
  defaultValue: string;
  options: { value: string; label: string; count?: number }[];
  onChange: (value: string) => void;
};

export function ListFilterSelect({ group }: { group: ListFilterGroup }) {
  return (
    <BasicSelect
      aria-label={group.label}
      prefixLabel={group.label}
      filtered={group.value !== group.defaultValue}
      className="w-fit"
      triggerClassName="cursor-pointer py-0 text-xs [&>svg]:size-3.5 [&>svg]:transition-transform aria-expanded:[&>svg]:rotate-180"
      align="start"
      value={group.value}
      onValueChange={group.onChange}
      items={group.options.map(({ value, label, count }) => ({
        value,
        label,
        detail: count !== undefined && (
          <span className="ml-auto rounded-sm bg-muted px-1 text-[11px] tabular-nums text-muted-foreground">
            {count}
          </span>
        ),
      }))}
    />
  );
}

export function ListFilterMenu({
  label = "筛选",
  groups,
}: {
  label?: string;
  groups: ListFilterGroup[];
}) {
  const changed = groups.filter((group) => group.value !== group.defaultValue);
  return (
    <div role="group" aria-label={label} className="flex min-w-0 flex-wrap items-center gap-2">
      {groups.map((group) => (
        <ListFilterSelect key={group.key} group={group} />
      ))}
      {changed.length > 0 && (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="text-muted-foreground hover:text-foreground"
          title="恢复默认"
          aria-label="恢复默认"
          onClick={() => changed.forEach((group) => group.onChange(group.defaultValue))}
        >
          <UndoIcon />
        </Button>
      )}
    </div>
  );
}
