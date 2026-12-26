import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem,
  DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuShortcut,
  DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  ActivityIcon, CalendarIcon,
  ClockIcon, FileTextIcon, HardDriveIcon, ListArrowDownIcon, ListChecksIcon,
  LogInIcon, UndoIcon, UserSearchIcon, type SolarIcon,
} from "@/components/ui/solar-icons";

type Option = { value: string; label: string; count?: number };
export type ListFilterGroup = {
  key: string;
  label: string;
  searchable?: boolean;
  defaultValue: string;
  options: Option[];
} & (
  | { value: string; onChange: (value: string) => void }
  | { values: string[]; onValuesChange: (values: string[]) => void }
);

const icons: Record<string, SolarIcon> = {
  category: UserSearchIcon, availability: UserSearchIcon, authorization: LogInIcon,
  runtime: ActivityIcon, source: HardDriveIcon, sort: ListArrowDownIcon,
  mode: FileTextIcon, episodes: FileTextIcon, cover: FileTextIcon,
  frequency: ClockIcon, period: CalendarIcon, login: LogInIcon, collection: ActivityIcon,
};

function selected(group: ListFilterGroup) {
  if ("values" in group) return group.values;
  return group.value === group.defaultValue ? [] : [group.value];
}

function reset(group: ListFilterGroup) {
  if ("values" in group) group.onValuesChange([]);
  else group.onChange(group.defaultValue);
}

function FilterSearch({ label, value, onChange }: {
  label: string; value: string; onChange: (query: string) => void;
}) {
  return <>
    <Input className="h-6.5 px-2 text-xs md:text-xs" type="search" aria-label={label} placeholder={label} value={value}
      onChange={event => onChange(event.target.value)}
      onKeyDown={event => {
        // Let the menu handle navigation, but keep typing and IME input in the field.
        if (event.nativeEvent.isComposing || !["Escape", "Tab", "ArrowDown", "ArrowUp"].includes(event.key)) {
          event.stopPropagation();
        }
      }} />
    <DropdownMenuSeparator />
  </>;
}

function FilterOptions({ group }: { group: ListFilterGroup }) {
  const [query, setQuery] = useState("");
  const showSearch = group.searchable && group.options.length > 8;
  const options = showSearch
    ? group.options.filter(item => item.label.toLowerCase().includes(query.trim().toLowerCase()))
    : group.options;
  const items = options.map(({ value, label, count }) => {
    const content = <>
      {label}
      {count !== undefined && <DropdownMenuShortcut>{count}</DropdownMenuShortcut>}
    </>;
    if ("values" in group) {
      const all = value === group.defaultValue;
      return (
        <DropdownMenuCheckboxItem key={value} closeOnClick={false}
          checked={all ? !group.values.length : group.values.includes(value)}
          onCheckedChange={checked => {
            if (all) reset(group);
            else group.onValuesChange(checked ? [...group.values, value] : group.values.filter(v => v !== value));
          }}>
          {content}
        </DropdownMenuCheckboxItem>
      );
    }
    return <DropdownMenuRadioItem key={value} value={value}>{content}</DropdownMenuRadioItem>;
  });
  return <>
    {showSearch && <FilterSearch label={`搜索${group.label}`} value={query} onChange={setQuery} />}
    {"values" in group ? items : (
      <DropdownMenuRadioGroup value={group.value} onValueChange={group.onChange}>
        {items}
      </DropdownMenuRadioGroup>
    )}
    {!items.length && <DropdownMenuItem disabled>没有匹配的选项</DropdownMenuItem>}
  </>;
}

function FilterGroups({ groups }: { groups: ListFilterGroup[] }) {
  const [query, setQuery] = useState("");
  const visible = groups.filter(group => group.label.toLowerCase().includes(query.trim().toLowerCase()));
  const changed = groups.filter(group => selected(group).length);
  return <>
    <FilterSearch label="搜索筛选条件" value={query} onChange={setQuery} />
    {visible.map(group => {
      const Icon = icons[group.key] ?? ListChecksIcon;
      const count = selected(group).length;
      return (
        <DropdownMenuSub key={group.key}>
          <DropdownMenuSubTrigger>
            <Icon />
            {group.label}
            {count > 0 && <Badge variant="secondary">{count}</Badge>}
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-44 sm:w-48" aria-label={group.label}>
            <FilterOptions group={group} />
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      );
    })}
    {!visible.length && <DropdownMenuItem disabled>没有匹配的条件</DropdownMenuItem>}
    {changed.length > 0 && <>
      <DropdownMenuSeparator />
      <DropdownMenuItem onClick={() => changed.forEach(reset)}>
        <UndoIcon />恢复默认
      </DropdownMenuItem>
    </>}
  </>;
}

export function ListFilterMenu({ label = "筛选", groups }: { label?: string; groups: ListFilterGroup[] }) {
  const changed = groups.filter(group => selected(group).length);
  const summary = changed.map(group => {
    const values = selected(group);
    return group.label + " · " + group.options.filter(item => values.includes(item.value)).map(item => item.label).join("、");
  }).join("，");
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button type="button" variant="secondary" size="icon-sm" />}
        className="relative"
        aria-label={label} title={summary || label}>
        <svg className="size-3.5" aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
          <path d="M3 5h14M5.5 10h9M8 15h4" />
        </svg>
        {changed.length > 0 && <span className="absolute -top-1 -right-1 grid size-3.5 place-items-center rounded-full bg-primary text-[10px] text-primary-foreground">
          {changed.length}
        </span>}
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-44 sm:w-48" aria-label={label}>
        <FilterGroups groups={groups} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
