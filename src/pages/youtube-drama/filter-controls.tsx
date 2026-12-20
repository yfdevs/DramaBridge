import { BasicSelect } from "@/components/ui/basic-select";
import { cn } from "@/lib/utils";

type PageSizeOption = { value: string; label: string };
type PageSizeProps = {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: PageSizeOption[];
  className?: string;
};

export function YoutubePageSizeSelect({
  label,
  value,
  onChange,
  options,
  className,
}: PageSizeProps) {
  const visibleOptions = options.filter((option) => option.label.trim());
  const selected = visibleOptions.find((option) => option.value === value);
  return (
    <BasicSelect
      size="xs"
      aria-label={label}
      title={label}
      className={cn("w-32", className)}
      triggerClassName="data-[size=xs]:h-8"
      contentClassName="youtube-theme"
      items={visibleOptions}
      value={selected ? value : null}
      onValueChange={onChange}
    />
  );
}
