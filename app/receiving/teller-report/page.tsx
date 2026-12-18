'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { apiClient, TellerReport, TellerReportCategory, TellerReportEntry } from '@/lib/api-client';
import { useAuth } from '@/contexts/AuthContext';
import Button from '@/components/ui/Button';
import Pagination from '@/components/ui/Pagination';
import { useClientPagination } from '@/lib/hooks/useClientPagination';
import { exportToExcel, exportToPDF, type SummaryItem } from '@/lib/utils/export';

// ─── Labels ──────────────────────────────────────────────────────────────────

const CATEGORY: Record<TellerReportCategory, { label: string; badge: string }> = {
  PAYOUT:      { label: 'Payout',                badge: 'bg-emerald-100 text-emerald-800' },
  PARTIAL:     { label: 'Partial payment',       badge: 'bg-amber-100 text-amber-800' },
  MULTI:       { label: 'Multi-receiver payout', badge: 'bg-teal-100 text-teal-800' },
  REVERSAL:    { label: 'Payout reversal',       badge: 'bg-rose-100 text-rose-800' },
  FROM_VAULT:  { label: 'Cash from vault',       badge: 'bg-blue-100 text-blue-800' },
  FROM_BANK:   { label: 'Cash load',             badge: 'bg-indigo-100 text-indigo-800' },
  FROM_TELLER: { label: 'Cash from teller',      badge: 'bg-sky-100 text-sky-800' },
  TO_VAULT:    { label: 'Returned to vault',     badge: 'bg-violet-100 text-violet-800' },
  TO_BANK:     { label: 'Sent to bank',          badge: 'bg-purple-100 text-purple-800' },
  TO_TELLER:   { label: 'Cash to teller',        badge: 'bg-fuchsia-100 text-fuchsia-800' },
  ADJUSTMENT:  { label: 'Reconciliation adj.',   badge: 'bg-orange-100 text-orange-800' },
  OTHER:       { label: 'Other',                 badge: 'bg-gray-100 text-gray-700' },
};

const PAYOUT_KINDS: TellerReportCategory[] = ['PAYOUT', 'PARTIAL', 'MULTI'];

/** Type-filter groups: several kinds under one option. */
const TYPE_GROUPS: Record<string, { label: string; kinds: TellerReportCategory[] }> = {
  PAYOUTS:   { label: 'All payouts',                          kinds: PAYOUT_KINDS },
  VAULT:     { label: 'All vault transfers (to & from)',     kinds: ['FROM_VAULT', 'TO_VAULT'] },
  CASH_IN:   { label: 'All cash in (vault, loads, teller)',  kinds: ['FROM_VAULT', 'FROM_BANK', 'FROM_TELLER'] },
};

const TYPE_OPTIONS: Array<{ value: string; label: string }> = [
  { value: '', label: 'All types' },
  ...Object.entries(TYPE_GROUPS).map(([value, g]) => ({ value, label: g.label })),
  ...(Object.keys(CATEGORY) as TellerReportCategory[]).map((k) => ({ value: k, label: CATEGORY[k].label })),
];

/** Where a cash load came from, as chosen on the Load Cash screen. */
const LOAD_SOURCE: Record<string, string> = {
  BANK_WITHDRAWAL: 'Bank withdrawal',
  CASH_BROUGHT_IN: 'Cash brought in',
  AGENT_DEPOSIT: 'Agent deposit',
  OTHER: 'Other',
};
function loadSource(e: TellerReportEntry): string | null {
  if (e.category !== 'FROM_BANK') return null;
  const m = e.description.match(/External cash load — ([A-Z_]+)/);
  return m ? LOAD_SOURCE[m[1]] ?? m[1] : null;
}

function matchesType(e: TellerReportEntry, filter: string) {
  if (!filter) return true;
  const group = TYPE_GROUPS[filter];
  return group ? group.kinds.includes(e.category) : e.category === filter;
}

const MODE_LABEL: Record<string, string> = { CASH: 'Cash', BANK: 'Bank', MOMO: 'MoMo' };

// ─── Helpers ─────────────────────────────────────────────────────────────────

const fmt = (n: number) => n.toLocaleString('en-GH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const ghs = (n: number) => `GHS ${fmt(n)}`;
const iso = (d: Date) => d.toISOString().slice(0, 10);

function presets() {
  const now = new Date();
  const today = iso(now);
  const monday = new Date(now);
  monday.setUTCDate(now.getUTCDate() - ((now.getUTCDay() + 6) % 7));
  const firstOfMonth = today.slice(0, 7) + '-01';
  const lastMonthEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0));
  const lastMonthStart = iso(lastMonthEnd).slice(0, 7) + '-01';
  return [
    { label: 'Today', from: today, to: today },
    { label: 'This week', from: iso(monday), to: today },
    { label: 'This month', from: firstOfMonth, to: today },
    { label: 'Last month', from: lastMonthStart, to: iso(lastMonthEnd) },
  ];
}

function fmtWhen(e: TellerReportEntry) {
  const date = new Date(e.entryDate + 'T12:00:00Z').toLocaleDateString('en-GH', { day: 'numeric', month: 'short', year: 'numeric' });
  const time = new Date(e.createdAt).toLocaleTimeString('en-GH', { hour: '2-digit', minute: '2-digit' });
  return { date, time };
}

function partyLabel(e: TellerReportEntry) {
  if (e.transactionCode) return e.receiverName || e.senderName || '—';
  return loadSource(e) ?? e.counterparty;
}

// ─── Page ────────────────────────────────────────────────────────────────────

export default function TellerReportPage() {
  const { user } = useAuth();
  const isTeller = user?.role === 'TELLER';
  const periodPresets = useMemo(presets, []);

  const [from, setFrom] = useState(periodPresets[2].from);
  const [to, setTo] = useState(periodPresets[2].to);
  const [tellerId, setTellerId] = useState('');

  const [typeFilter, setTypeFilter] = useState('');
  const [modeFilter, setModeFilter] = useState('');
  const [codeTypeFilter, setCodeTypeFilter] = useState('');
  const [search, setSearch] = useState('');

  const [report, setReport] = useState<TellerReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const requestSeq = useRef(0);

  useEffect(() => {
    if (!user || !from || !to) return;
    if (from > to) { setError('The start date is after the end date.'); return; }
    const seq = ++requestSeq.current;
    setLoading(true);
    setError('');
    apiClient.getTellerReport({ from, to, tellerId: tellerId || undefined }).then((res) => {
      if (seq !== requestSeq.current) return;
      if (res.success && res.data) {
        setReport(res.data);
      } else {
        setError(res.error ?? 'Failed to load the teller report');
        setReport(null);
      }
      setLoading(false);
    });
  }, [user, from, to, tellerId]);

  const entries = report?.entries ?? [];

  // Filtered rows — newest first for reading; balances were worked out in order.
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const digits = q.replace(/\D/g, '');
    return entries
      .filter((e) => {
        if (!matchesType(e, typeFilter)) return false;
        if (modeFilter && e.mode !== modeFilter) return false;
        if (codeTypeFilter && e.codeType !== codeTypeFilter) return false;
        if (q) {
          const hay = [e.transactionCode, e.senderName, e.receiverName, e.description, e.counterparty, CATEGORY[e.category].label, loadSource(e)]
            .join(' ').toLowerCase();
          const phoneHit = digits.length >= 3 && e.receiverPhone.replace(/\D/g, '').includes(digits);
          if (!q.split(/\s+/).every((w) => hay.includes(w)) && !phoneHit) return false;
        }
        return true;
      })
      .slice()
      .reverse();
  }, [entries, typeFilter, modeFilter, codeTypeFilter, search]);

  const pager = useClientPagination(filtered, `${from}|${to}|${tellerId}|${typeFilter}|${modeFilter}|${codeTypeFilter}|${search}`);

  // Period summary — always the whole period, whatever the filters.
  const summary = useMemo(() => {
    const byCat = new Map<TellerReportCategory, { count: number; moneyIn: number; moneyOut: number }>();
    const payoutByMode: Record<string, number> = {};
    let moneyIn = 0, moneyOut = 0, payoutCount = 0, payoutTotal = 0;
    for (const e of entries) {
      const c = byCat.get(e.category) ?? { count: 0, moneyIn: 0, moneyOut: 0 };
      c.count += 1; c.moneyIn += e.moneyIn; c.moneyOut += e.moneyOut;
      byCat.set(e.category, c);
      moneyIn += e.moneyIn; moneyOut += e.moneyOut;
      if (PAYOUT_KINDS.includes(e.category)) {
        payoutCount += 1; payoutTotal += e.moneyOut;
        const m = e.mode ?? 'OTHER';
        payoutByMode[m] = (payoutByMode[m] ?? 0) + e.moneyOut;
      }
    }
    const rows = (Object.keys(CATEGORY) as TellerReportCategory[])
      .filter((k) => byCat.has(k))
      .map((k) => ({ category: k, ...byCat.get(k)! }));
    return { rows, moneyIn, moneyOut, payoutCount, payoutTotal, payoutByMode };
  }, [entries]);

  const filteredIn = filtered.reduce((s, e) => s + e.moneyIn, 0);
  const filteredOut = filtered.reduce((s, e) => s + e.moneyOut, 0);
  const hasFilter = !!(typeFilter || modeFilter || codeTypeFilter || search.trim());
  const periodLabel = from === to ? from : `${from} to ${to}`;
  const tellerName = report?.teller?.name ?? '';

  // ── Exports — the filtered rows, oldest first, with the period summary ─────
  const exportHeaders = ['Date', 'Time', 'Type', 'Code', 'Receiver / Party', 'Sender', 'Mode', 'Description', 'In (GHS)', 'Out (GHS)', 'Till balance (GHS)'];
  const exportRows = () => filtered.slice().reverse().map((e) => {
    const { date, time } = fmtWhen(e);
    return [
      date, time, CATEGORY[e.category].label, e.transactionCode ?? '', partyLabel(e), e.senderName,
      e.mode ? MODE_LABEL[e.mode] ?? e.mode : '', e.description,
      e.moneyIn ? fmt(e.moneyIn) : '', e.moneyOut ? fmt(e.moneyOut) : '', fmt(e.balanceAfter),
    ];
  });
  const exportSummary = (): SummaryItem[] => [
    { label: 'Teller', value: tellerName },
    { label: 'Opening balance', value: ghs(report?.openingBalance ?? 0) },
    { label: 'Cash in', value: ghs(summary.moneyIn), highlight: 'blue' },
    { label: `Paid out (${summary.payoutCount})`, value: ghs(summary.payoutTotal), highlight: 'green' },
    { label: 'Total out', value: ghs(summary.moneyOut), highlight: 'red' },
    { label: 'Closing balance', value: ghs(report?.closingBalance ?? 0), highlight: 'purple' },
    ...(hasFilter ? [{ label: 'Rows in this export', value: `${filtered.length} of ${entries.length}` }] : []),
  ];
  const safeName = tellerName.replace(/[^\w-]+/g, '_');
  const handlePdf = () => exportToPDF(
    `Teller Report — ${tellerName.replace(/[<>&"]/g, '')}`,
    exportHeaders,
    exportRows(),
    `Period: ${periodLabel}${hasFilter ? ' · filtered' : ''}`,
    exportSummary()
  );
  const handleExcel = () => exportToExcel(
    'Teller Report', exportHeaders, exportRows(), `teller-report-${safeName}-${from}${from !== to ? `-to-${to}` : ''}`, exportSummary()
  );

  const inputCls = 'px-3 py-2 border border-gray-200 rounded-xl text-sm bg-white focus:ring-2 focus:ring-emerald-500 focus:border-transparent outline-none';

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-gray-900 tracking-tight">Teller Report</h1>
          <p className="text-sm text-gray-400 mt-0.5">
            Everything that went through {isTeller ? 'your' : tellerName ? `${tellerName}'s` : 'the'} till — payouts, cash in and out, reversals and adjustments
          </p>
        </div>
        <div className="flex gap-2 shrink-0">
          <Button variant="secondary" onClick={handlePdf} disabled={loading || filtered.length === 0}>PDF</Button>
          <Button variant="secondary" onClick={() => void handleExcel()} disabled={loading || filtered.length === 0}>Excel</Button>
        </div>
      </div>

      {/* Period + teller */}
      <div className="bg-white rounded-2xl border border-gray-100 shadow-sm p-4 space-y-3">
        <div className="flex flex-wrap gap-2 items-center">
          {!isTeller && (report?.tellers.length ?? 0) > 0 && (
            <select value={tellerId || report?.teller?.id || ''} onChange={(e) => setTellerId(e.target.value)} className={`${inputCls} min-w-48`}>
              {report!.tellers.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
          )}
          <label className="text-xs font-medium text-gray-400">From</label>
          <input type="date" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} className={inputCls} />
          <label className="text-xs font-medium text-gray-400">To</label>
          <input type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} className={inputCls} />
          <div className="flex flex-wrap gap-1.5">
            {periodPresets.map((p) => {
              const active = p.from === from && p.to === to;
              return (
                <button key={p.label} type="button" onClick={() => { setFrom(p.from); setTo(p.to); }}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors ${active ? 'bg-emerald-600 border-emerald-600 text-white' : 'border-gray-200 text-gray-600 hover:bg-gray-50'}`}>
                  {p.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Row filters */}
        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
          <input type="text" value={search} onChange={(e) => setSearch(e.target.value)}
            placeholder="Search code, name, phone or description…" className={`${inputCls} sm:flex-1 sm:min-w-56`} />
          <select value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)} className={inputCls}>
            {TYPE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
          <select value={modeFilter} onChange={(e) => setModeFilter(e.target.value)} className={inputCls}>
            <option value="">All modes</option>
            <option value="CASH">Cash</option>
            <option value="BANK">Bank</option>
            <option value="MOMO">MoMo</option>
          </select>
          <select value={codeTypeFilter} onChange={(e) => setCodeTypeFilter(e.target.value)} className={inputCls}>
            <option value="">Standard &amp; additional</option>
            <option value="STANDARD">Standard only</option>
            <option value="ADDITIONAL">Additional only</option>
          </select>
          {hasFilter && (
            <button type="button" onClick={() => { setTypeFilter(''); setModeFilter(''); setCodeTypeFilter(''); setSearch(''); }}
              className="text-xs text-gray-500 hover:text-red-600 underline whitespace-nowrap">
              Clear filters
            </button>
          )}
        </div>
      </div>

      {error && <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-red-700 text-sm">{error}</div>}
      {report?.truncated && (
        <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl text-amber-800 text-sm">
          This period has more than 10,000 till entries; only the first 10,000 are shown. Choose a shorter period.
        </div>
      )}

      {loading && !report ? (
        <div className="flex items-center justify-center h-48 bg-white rounded-2xl border border-gray-100">
          <div className="animate-spin rounded-full h-7 w-7 border-2 border-emerald-600 border-t-transparent" />
        </div>
      ) : report && (
        <>
          {/* Summary for the whole period */}
          <div className={`grid grid-cols-2 lg:grid-cols-5 gap-3 ${loading ? 'opacity-60' : ''}`}>
            {[
              { label: 'Opening balance', value: ghs(report.openingBalance), sub: `start of ${from}`, color: 'text-gray-900' },
              { label: 'Cash in', value: ghs(summary.moneyIn), sub: 'vault, cash loads & reversals', color: 'text-blue-700' },
              {
                label: 'Paid out', value: ghs(summary.payoutTotal), color: 'text-emerald-700',
                sub: `${summary.payoutCount} payout${summary.payoutCount !== 1 ? 's' : ''}` +
                  Object.entries(summary.payoutByMode).map(([m, v]) => ` · ${MODE_LABEL[m] ?? m} ${fmt(v)}`).join(''),
              },
              { label: 'Total out', value: ghs(summary.moneyOut), sub: 'payouts, returns & adj.', color: 'text-rose-700' },
              { label: 'Closing balance', value: ghs(report.closingBalance), sub: `end of ${to}`, color: 'text-violet-700' },
            ].map((k) => (
              <div key={k.label} className="bg-white rounded-2xl border border-gray-100 shadow-sm p-4">
                <p className="text-[11px] font-semibold uppercase tracking-wider text-gray-400">{k.label}</p>
                <p className={`text-lg sm:text-xl font-bold mt-1 tabular-nums ${k.color}`}>{k.value}</p>
                <p className="text-[11px] text-gray-400 mt-0.5 leading-snug">{k.sub}</p>
              </div>
            ))}
          </div>

          {/* Breakdown by type — tap a row to filter by it */}
          {summary.rows.length > 0 && (
            <div className="bg-white rounded-2xl border border-gray-100 shadow-sm overflow-hidden">
              <div className="px-5 py-3 border-b border-gray-100 text-sm font-semibold text-gray-700">By type — {periodLabel}</div>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="bg-gray-50/60 text-[11px] uppercase tracking-wider text-gray-400">
                      <th className="text-left py-2 px-4 font-semibold">Type</th>
                      <th className="text-right py-2 px-4 font-semibold">Count</th>
                      <th className="text-right py-2 px-4 font-semibold">In</th>
                      <th className="text-right py-2 px-4 font-semibold">Out</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-50">
                    {summary.rows.map((r) => (
                      <tr key={r.category} onClick={() => setTypeFilter(typeFilter === r.category ? '' : r.category)}
                        className={`cursor-pointer transition-colors ${typeFilter === r.category ? 'bg-emerald-50' : 'hover:bg-gray-50'}`}>
                        <td className="py-2 px-4">
                          <span className={`text-[11px] font-semibold px-2 py-0.5 rounded-md ${CATEGORY[r.category].badge}`}>{CATEGORY[r.category].label}</span>
                        </td>
                        <td className="py-2 px-4 text-right tabular-nums">{r.count}</td>
                        <td className="py-2 px-4 text-right tabular-nums text-blue-700">{r.moneyIn ? fmt(r.moneyIn) : '—'}</td>
                        <td className="py-2 px-4 text-right tabular-nums text-rose-700">{r.moneyOut ? fmt(r.moneyOut) : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Entries */}
          <div className={`bg-white rounded-2xl border border-gray-100 shadow-sm overflow-hidden ${loading ? 'opacity-60' : ''}`}>
            <div className="px-5 py-3 border-b border-gray-100 flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm font-semibold text-gray-700">
                {filtered.length.toLocaleString()} entr{filtered.length === 1 ? 'y' : 'ies'}
                {hasFilter && <span className="font-normal text-gray-400"> of {entries.length.toLocaleString()}</span>}
              </span>
              <span className="text-xs text-gray-500 tabular-nums">
                In <strong className="text-blue-700">{fmt(filteredIn)}</strong> · Out <strong className="text-rose-700">{fmt(filteredOut)}</strong>
              </span>
            </div>

            {filtered.length === 0 ? (
              <div className="py-16 text-center text-sm text-gray-400">
                {entries.length === 0 ? `Nothing went through this till in ${periodLabel}.` : 'No entries match the filters.'}
              </div>
            ) : (
              <>
                {/* Mobile cards */}
                <div className="sm:hidden divide-y divide-gray-100">
                  {pager.pageItems.map((e) => {
                    const { date, time } = fmtWhen(e);
                    return (
                      <div key={e.id} className="px-4 py-3">
                        <div className="flex items-start justify-between gap-2">
                          <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-md ${CATEGORY[e.category].badge}`}>{CATEGORY[e.category].label}</span>
                          <span className={`font-bold tabular-nums ${e.moneyIn ? 'text-blue-700' : 'text-rose-700'}`}>
                            {e.moneyIn ? '+' : '−'}{fmt(e.moneyIn || e.moneyOut)}
                          </span>
                        </div>
                        <p className="mt-1 text-sm font-medium text-gray-800 truncate">
                          {e.transactionCode && <span className="font-mono text-xs text-blue-600 mr-1.5">{e.transactionCode}</span>}
                          {partyLabel(e)}
                        </p>
                        <p className="text-xs text-gray-400 mt-0.5">
                          {date} {time}{e.mode ? ` · ${MODE_LABEL[e.mode] ?? e.mode}` : ''} · bal {fmt(e.balanceAfter)}
                        </p>
                      </div>
                    );
                  })}
                </div>

                {/* Desktop table */}
                <div className="hidden sm:block overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="bg-gray-50/60 text-[11px] uppercase tracking-wider text-gray-400">
                        <th className="text-left py-2.5 px-4 font-semibold">Date</th>
                        <th className="text-left py-2.5 px-4 font-semibold">Type</th>
                        <th className="text-left py-2.5 px-4 font-semibold">Code</th>
                        <th className="text-left py-2.5 px-4 font-semibold">Receiver / party</th>
                        <th className="text-left py-2.5 px-4 font-semibold">Mode</th>
                        <th className="text-left py-2.5 px-4 font-semibold">Description</th>
                        <th className="text-right py-2.5 px-4 font-semibold">In</th>
                        <th className="text-right py-2.5 px-4 font-semibold">Out</th>
                        <th className="text-right py-2.5 px-4 font-semibold">Balance</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-50">
                      {pager.pageItems.map((e) => {
                        const { date, time } = fmtWhen(e);
                        return (
                          <tr key={e.id} className="hover:bg-gray-50/60">
                            <td className="py-2.5 px-4 whitespace-nowrap text-gray-600">
                              {date}<span className="block text-[11px] text-gray-400">{time}</span>
                            </td>
                            <td className="py-2.5 px-4 whitespace-nowrap">
                              <span className={`text-[11px] font-semibold px-2 py-0.5 rounded-md ${CATEGORY[e.category].badge}`}>{CATEGORY[e.category].label}</span>
                              {e.codeType === 'ADDITIONAL' && <span className="ml-1 text-[10px] font-semibold text-orange-600">ADD</span>}
                            </td>
                            <td className="py-2.5 px-4 font-mono text-xs text-blue-600 whitespace-nowrap">{e.transactionCode ?? '—'}</td>
                            <td className="py-2.5 px-4 text-gray-700">
                              {partyLabel(e)}
                              {e.transactionCode && e.senderName && <span className="block text-[11px] text-gray-400">from {e.senderName}</span>}
                            </td>
                            <td className="py-2.5 px-4 text-gray-600">{e.mode ? MODE_LABEL[e.mode] ?? e.mode : '—'}</td>
                            <td className="py-2.5 px-4 text-xs text-gray-500 max-w-64 truncate" title={e.description}>
                              {e.description}
                              {!isTeller && e.enteredBy && <span className="block text-[11px] text-gray-400">by {e.enteredBy}</span>}
                            </td>
                            <td className="py-2.5 px-4 text-right tabular-nums text-blue-700">{e.moneyIn ? fmt(e.moneyIn) : ''}</td>
                            <td className="py-2.5 px-4 text-right tabular-nums text-rose-700">{e.moneyOut ? fmt(e.moneyOut) : ''}</td>
                            <td className="py-2.5 px-4 text-right tabular-nums font-medium text-gray-800">{fmt(e.balanceAfter)}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                <Pagination
                  className="px-5 py-3 border-t border-gray-100"
                  page={pager.page}
                  totalPages={pager.totalPages}
                  totalItems={pager.totalItems}
                  pageSize={pager.pageSize}
                  onPageChange={pager.setPage}
                />
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
}
