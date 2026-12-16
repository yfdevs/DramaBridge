import { UndoIcon } from "@/components/ui/solar-icons";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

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
    <Select
      items={group.options}
      value={group.value}
      onValueChange={(value) => {
        if (value !== null) group.onChange(value);
      }}
    >
      <SelectTrigger
        aria-label={group.label}
        data-filtered={group.value !== group.defaultValue || undefined}
        className="group/filter max-w-full cursor-pointer gap-1.5 py-0 pr-2 text-xs [&>svg]:size-3.5 [&>svg]:transition-transform aria-expanded:[&>svg]:rotate-180"
      >
        <span className="shrink-0 text-muted-foreground">{group.label}</span>
        <SelectValue className="min-w-0 max-w-44 truncate rounded-sm px-1.5 py-0.5 font-medium group-data-filtered/filter:bg-primary/10 group-data-filtered/filter:text-primary" />
      </SelectTrigger>
      <SelectContent
        align="start"
        alignItemWithTrigger={false}
        className="w-max min-w-[max(8rem,var(--anchor-width))] motion-reduce:animate-none"
      >
        <SelectGroup>
          {group.options.map((option) => (
            <SelectItem key={option.value} value={option.value} className="min-h-7 cursor-pointer px-2 pr-8 text-xs data-selected:bg-primary/5 data-selected:font-medium data-highlighted:bg-accent">
              {option.label}
              {option.count !== undefined && (
                <span className="ml-auto rounded-sm bg-muted px-1 text-[11px] tabular-nums text-muted-foreground">
                  {option.count}
                </span>
              )}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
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
