import type { ComponentProps } from "react";
import { cn } from "cn";
import { Badge } from "./badge";

const colors = {
  success: "bg-[#e6f6eb] text-[#18794e] dark:bg-[#132d21] dark:text-[#3dd68c]",
  error: "bg-[#feebec] text-[#ce2c31] dark:bg-[#3b1219] dark:text-[#ff9592]",
  active: "bg-[#e6f4fe] text-[#006adc] dark:bg-[#0d2847] dark:text-[#70b8ff]",
  waiting: "bg-[#fff1d6] text-[#9e5000] dark:bg-[#302008] dark:text-[#ffca16]",
  paused: "bg-[#f4f0fe] text-[#6550b9] dark:bg-[#291f43] dark:text-[#baa7ff]",
  neutral: "bg-[#f0f0f0] text-[#646464] dark:bg-[#282828] dark:text-[#b4b4b4]",
};

export type StatusTone = keyof typeof colors;

export function StatusTag({ tone, className, ...props }: Omit<ComponentProps<typeof Badge>, "variant"> & {
  tone: StatusTone;
}) {
  return (
    <Badge {...props} variant="secondary" data-tone={tone}
      className={cn("max-w-full align-middle", colors[tone], className)} />
  );
}
