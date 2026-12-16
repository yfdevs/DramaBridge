import { useCallback, useEffect, useState } from "react";

export function useYoutubePagination<T>(items: T[]) {
  const [page, setPage] = useState(1);
  const [fixedSize, setFixedSize] = useState(0);
  const [capacity, setCapacity] = useState(10);
  const pageSize = fixedSize || capacity;
  const containerRef = useCallback((container: HTMLDivElement | null) => {
    if (!container) return;
    const observer = new ResizeObserver(() => {
      const header = container.querySelector("thead");
      const rowHeight = parseFloat(getComputedStyle(container).getPropertyValue("--table-row-height"));
      if (!header || !rowHeight) return;
      const available = container.clientHeight - header.offsetHeight;
      setCapacity(Math.max(10, Math.floor(available / rowHeight)));
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, []);
  const pageCount = Math.max(1, Math.ceil(items.length / pageSize));
  const currentPage = Math.min(page, pageCount);
  useEffect(() => setPage((value) => Math.min(value, pageCount)), [pageCount]);
  return {
    page: currentPage,
    fixedSize,
    containerRef,
    pageCount,
    total: items.length,
    items: items.slice((currentPage - 1) * pageSize, currentPage * pageSize),
    setPage,
    reset: () => setPage(1),
    setPageSize: (value: number) => {
      setFixedSize(value);
      setPage(1);
    },
  };
}
