'use client';

interface PaginationProps {
  page: number;
  totalPages: number;
  totalItems: number;
  pageSize: number;
  onPageChange: (page: number) => void;
  className?: string;
}

/** Page numbers to show: first, last, and a window around the current page. */
function pageList(page: number, totalPages: number): Array<number | '…'> {
  const pages = new Set([1, totalPages, page - 1, page, page + 1]);
  const sorted = [...pages].filter((p) => p >= 1 && p <= totalPages).sort((a, b) => a - b);
  const out: Array<number | '…'> = [];
  sorted.forEach((p, i) => {
    if (i > 0 && p - sorted[i - 1] > 1) out.push('…');
    out.push(p);
  });
  return out;
}

export default function Pagination({ page, totalPages, totalItems, pageSize, onPageChange, className = '' }: PaginationProps) {
  if (totalItems === 0) return null;
  const from = (page - 1) * pageSize + 1;
  const to = Math.min(page * pageSize, totalItems);
  const btn = 'min-w-8 h-8 px-2 rounded-lg text-sm font-medium transition-colors disabled:opacity-40 disabled:cursor-not-allowed';

  return (
    <div className={`flex flex-col sm:flex-row items-center justify-between gap-2 ${className}`}>
      <p className="text-xs text-gray-500">
        Showing <strong>{from.toLocaleString()}</strong>–<strong>{to.toLocaleString()}</strong> of{' '}
        <strong>{totalItems.toLocaleString()}</strong>
      </p>
      {totalPages > 1 && (
        <nav className="flex items-center gap-1" aria-label="Pagination">
          <button type="button" className={`${btn} text-gray-600 hover:bg-gray-100`} disabled={page === 1}
            onClick={() => onPageChange(page - 1)}>‹ Prev</button>
          {pageList(page, totalPages).map((p, i) =>
            p === '…' ? (
              <span key={`gap-${i}`} className="px-1 text-gray-400 text-sm">…</span>
            ) : (
              <button key={p} type="button" onClick={() => onPageChange(p)} aria-current={p === page ? 'page' : undefined}
                className={`${btn} ${p === page ? 'bg-blue-600 text-white' : 'text-gray-600 hover:bg-gray-100'}`}>
                {p}
              </button>
            )
          )}
          <button type="button" className={`${btn} text-gray-600 hover:bg-gray-100`} disabled={page === totalPages}
            onClick={() => onPageChange(page + 1)}>Next ›</button>
        </nav>
      )}
    </div>
  );
}

/** Banner for a search that spans all dates, and for a result cut off at the fetch cap. */
export function SearchScopeNote({ searching, truncated, loaded, total }: {
  searching: boolean; truncated: boolean; loaded: number; total: number;
}) {
  if (!searching && !truncated) return null;
  return (
    <div className={`px-3.5 py-2 rounded-xl text-xs border ${truncated ? 'bg-amber-50 border-amber-200 text-amber-800' : 'bg-blue-50 border-blue-100 text-blue-700'}`}>
      {searching && <span>Searching <strong>all dates</strong> — the date range is ignored while you search. </span>}
      {truncated && (
        <span>
          {total.toLocaleString()} records match; only the first {loaded.toLocaleString()} are loaded.
          {' '}Narrow the search or the date range to see the rest.
        </span>
      )}
    </div>
  );
}
