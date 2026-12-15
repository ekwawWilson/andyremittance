import { useEffect, useMemo, useState } from 'react';

export const DEFAULT_PAGE_SIZE = 50;

/**
 * Splits an already-filtered list into pages. Totals and exports keep using the
 * full list; only the rendered rows are paged. Goes back to page 1 whenever
 * `resetKey` changes (new search or filters), and never sits past the last page.
 */
export function useClientPagination<T>(items: T[], resetKey: unknown, pageSize = DEFAULT_PAGE_SIZE) {
  const [page, setPage] = useState(1);
  const totalPages = Math.max(1, Math.ceil(items.length / pageSize));

  useEffect(() => { setPage(1); }, [resetKey]);
  useEffect(() => { if (page > totalPages) setPage(totalPages); }, [page, totalPages]);

  const current = Math.min(page, totalPages);
  const pageItems = useMemo(
    () => items.slice((current - 1) * pageSize, current * pageSize),
    [items, current, pageSize]
  );

  return { page: current, setPage, totalPages, pageItems, pageSize, totalItems: items.length };
}
