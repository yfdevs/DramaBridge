import type { ReactNode } from "react";
import { cn } from "cn";
import { Field } from "@/components/ui/field";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

// ReUI @reui/c-select-1, with controlled values for forms, filters and table rows.
type BasicSelectProps<T extends string | number> = {
  items: readonly { value: T; label: string; disabled?: boolean; detail?: ReactNode }[];
  value: T | null;
  onValueChange: (value: T) => void;
  disabled?: boolean;
  placeholder?: string;
  id?: string;
  "aria-label"?: string;
  "aria-describedby"?: string;
  title?: string;
  size?: "xs" | "sm" | "default";
  className?: string;
  triggerClassName?: string;
  contentClassName?: string;
  positionerClassName?: string;
  prefixLabel?: string;
  filtered?: boolean;
  align?: "start" | "center" | "end";
};

export function BasicSelect<T extends string | number>({
  items,
  value,
  onValueChange,
  disabled,
  placeholder,
  className,
  triggerClassName,
  contentClassName,
  positionerClassName,
  align,
  prefixLabel,
  filtered,
  ...trigger
}: BasicSelectProps<T>) {
  return (
    <Field className={cn("min-w-0 max-w-full", className)}>
      <Select<T>
        items={items}
        value={value}
        disabled={disabled}
        onValueChange={(next) => {
          if (next !== null) onValueChange(next);
        }}
      >
        <SelectTrigger
          {...trigger}
          data-filtered={filtered || undefined}
          className={cn("w-full min-w-0", triggerClassName)}
        >
          {prefixLabel && <span className="shrink-0 text-muted-foreground">{prefixLabel}</span>}
          <SelectValue
            placeholder={value === null ? placeholder : undefined}
            className={cn(
              "min-w-0 truncate",
              prefixLabel && "max-w-44 rounded-sm px-1.5 py-0.5 font-medium",
              filtered && "bg-primary/10 text-primary",
            )}
          />
        </SelectTrigger>
        <SelectContent
          alignItemWithTrigger={false}
          align={align}
          positionerClassName={positionerClassName}
          className={cn(
            "w-max min-w-[max(9rem,var(--anchor-width))] max-w-(--available-width) motion-reduce:animate-none",
            contentClassName,
          )}
        >
          <SelectGroup>
            {items.map((item) => (
              <SelectItem key={item.value} value={item.value} disabled={item.disabled}>
                {item.label}
                {item.detail}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
    </Field>
  );
}
