import type { useYoutubePagination } from "./use-youtube-pagination";
import { YoutubePageSizeSelect } from "./filter-controls";
import {
  Pagination,
  PaginationContent,
  PaginationItem,
  PaginationLink,
  PaginationPrevious,
  PaginationNext,
  PaginationEllipsis,
} from "@/components/ui/pagination";

export function YoutubeListPagination({
  list,
}: {
  list: Omit<ReturnType<typeof useYoutubePagination>, "items">;
}) {
  if (list.total <= 10 && !list.fixedSize) return null;
  const pages = [...new Set([1, list.page - 1, list.page, list.page + 1, list.pageCount])]
    .filter((page) => page >= 1 && page <= list.pageCount)
    .sort((a, b) => a - b);
  const changePage = (event: React.MouseEvent, page: number) => {
    event.preventDefault();
    if (page >= 1 && page <= list.pageCount) list.setPage(page);
  };
  return (
    <div className="ml-auto flex shrink-0 items-center gap-2 text-xs">
      <YoutubePageSizeSelect
        label="每页条数"
        value={String(list.fixedSize)}
        onChange={(value) => list.setPageSize(Number(value))}
        className="w-24 min-w-0 data-[size=xs]:h-8"
        options={[0, 10, 20, 50].map((value) => ({
          value: String(value),
          label: value ? `${value} 条 / 页` : "自适应",
        }))}
      />
      <Pagination aria-label="列表分页" className="mx-0 w-auto">
        <PaginationContent>
          <PaginationItem>
            <PaginationPrevious
              size="icon-xs"
              text="上一页"
              aria-label="上一页"
              href="#"
              aria-disabled={list.page <= 1}
              tabIndex={list.page <= 1 ? -1 : 0}
              className={list.page <= 1 ? "pointer-events-none opacity-40" : ""}
              onClick={(event) => changePage(event, list.page - 1)}
            />
          </PaginationItem>
          {pages.map((page, index) => (
            <PaginationItem key={page} className="hidden items-center @min-[1040px]:flex">
              {index > 0 && page - pages[index - 1] > 1 && <PaginationEllipsis />}
              <PaginationLink
                size="icon-xs"
                href="#"
                isActive={page === list.page}
                aria-label={`第 ${page} 页`}
                onClick={(event) => changePage(event, page)}
              >
                {page}
              </PaginationLink>
            </PaginationItem>
          ))}
          <PaginationItem className="px-1 tabular-nums @min-[1040px]:hidden">
            {list.page} / {list.pageCount}
          </PaginationItem>
          <PaginationItem>
            <PaginationNext
              size="icon-xs"
              text="下一页"
              aria-label="下一页"
              href="#"
              aria-disabled={list.page >= list.pageCount}
              tabIndex={list.page >= list.pageCount ? -1 : 0}
              className={list.page >= list.pageCount ? "pointer-events-none opacity-40" : ""}
              onClick={(event) => changePage(event, list.page + 1)}
            />
          </PaginationItem>
        </PaginationContent>
      </Pagination>
    </div>
  );
}
