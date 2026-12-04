/**
 * migrate-legacy-remittance.ts
 *
 * Migrates the old Petros system's remittance data (SQL Server) into this
 * application's PostgreSQL database.
 *
 *   petros_MoneyRec_utbl        64,947 rows — the transaction
 *   petros_MoneyDelivered_utbl  99,622 rows — the payout (effectively 1:1)
 *
 * What the source does NOT carry, and how each gap is handled:
 *
 *   branch          Neither table records one, and it cannot be inferred (both
 *                   paying tellers span the whole date range). Every row is
 *                   assigned to --branch (default ACCRA) and the note says so.
 *   exchange rate   ExchangeRate.date is unique, but 1,178 of 1,187 business
 *                   days carry more than one implied rate. One modal rate per
 *                   day is stored; each transaction keeps its true rate in
 *                   exchangeRateUsed.
 *   transaction code  The old TransCode is just ddMM — 364 distinct values over
 *                   64,947 rows. Fresh codes are generated.
 *   receiving mode  Recovered from MoneyDelivered.ID_Type, which the old system
 *                   overloaded as the payout channel (MTN / VODAFONE /
 *                   AIRTEL-TIGO = mobile money, ID documents = cash).
 *   momo number     Lives at the end of the Recipient string, exactly as in the
 *                   Excel day-sheets, so the same parser handles it.
 *
 * Accounting: this writes NO journal entries and moves NO ledger balances.
 * Migrated rows are historical records only, so the books continue to reflect
 * live activity alone.
 *
 * Idempotent: every transaction's note carries a legacy marker, and rows
 * already present are skipped, so the script can be re-run or resumed safely.
 * ACCRA rows use [legacy:<TransAuto>]; every other branch has its own database
 * whose TransAuto numbers can collide with Accra's, so those use
 * [legacy-<BRANCH>:<TransAuto>] (e.g. [legacy-KUMASI:105634]).
 *
 * Preview: a dry run also writes legacy-preview-<BRANCH>.csv (every row, with
 * its status, mode and any flag) and reports rows that look like transfers
 * already in this system for ANY branch (same date, sender, receiver and CAD).
 * Pass --skip-duplicates to leave those out on --confirm, or --resolve-duplicates
 * to load them with the rules described at RESOLVE_DUPLICATES below.
 *
 * --fund-payable credits PAYABLE-GHS-<branch> with the unpaid rows' GHS total and
 * posts a SYNC_ALLOCATION journal (as an import does), so they can be paid out.
 * This is the only ledger movement the script ever makes, and only once per branch.
 *
 * Usage:
 *   npx tsx scripts/migrate-legacy-remittance.ts                 # dry run
 *   npx tsx scripts/migrate-legacy-remittance.ts --confirm
 *   npx tsx scripts/migrate-legacy-remittance.ts --confirm --year 2026
 *   npx tsx scripts/migrate-legacy-remittance.ts --confirm --branch KUMASI --skip-duplicates
 *
 * Source credentials come from the environment — never commit them:
 *   LEGACY_DB_SERVER  LEGACY_DB_NAME  LEGACY_DB_USER  LEGACY_DB_PASS  [LEGACY_DB_PORT=1433]
 */

import sql from 'mssql';
import { randomUUID } from 'crypto';
import { writeFileSync } from 'fs';
import { Prisma } from '@prisma/client';
import prisma from '../lib/db/prisma';
import { normaliseMomoNumber, tidyName } from '../lib/services/excel-import.parser';
import { nameKey, splitName } from '../lib/services/excel-import.service';
import { generateShortTransactionCode, generateTransactionCode } from '../lib/utils/transaction-code';

// ─── Options ─────────────────────────────────────────────────────────────────

const argv = process.argv.slice(2);
const CONFIRM = argv.includes('--confirm');
const arg = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const YEAR = arg('--year');
const BRANCH_CODE = (arg('--branch') ?? 'ACCRA').toUpperCase();
const SKIP_DUPLICATES = argv.includes('--skip-duplicates');
// Resolve look-alikes instead of loading them blindly:
//   paid here + paid there   → load as paid, noted
//   unpaid here + paid there → load as CANCELLED ("paid at <branch> as <code>")
//   paid here + open there   → load as paid AND close the open copy there
const RESOLVE_DUPLICATES = argv.includes('--resolve-duplicates');
// Create/credit the branch payable for the unpaid rows so tellers can pay them,
// exactly as a day-sheet import does. Runs once per branch.
const FUND_PAYABLE = argv.includes('--fund-payable');
const BATCH = 500;

// Accra was migrated first with the plain marker; other branches are namespaced.
const MARKER_PREFIX = BRANCH_CODE === 'ACCRA' ? '[legacy:' : `[legacy-${BRANCH_CODE}:`;
const markerOf = (transAuto: number) => `${MARKER_PREFIX}${transAuto}]`;
const MARKER_RE = new RegExp(`^${MARKER_PREFIX.replace(/[[\]]/g, '\\$&')}(\\d+)\\]`);

// ─── Source shape ────────────────────────────────────────────────────────────

interface LegacyRow {
  TransAuto: number;
  TransDate: Date;
  Sender: string | null;
  Recipient: string | null;
  CAN_Amount: number;
  Amount: number;
  Delivered: number;
  Returned: number;
  DeliveryDate: Date | null;
  ID_Type: string | null;
  DeliveredBy: string | null;
  ReceivedBy: string | null;
  ReceiptNo: string | null;
  EnteredBy: string | null;
}

/** The old system stored the payout channel in ID_Type, not an identity document. */
const MOMO_CHANNELS = new Set(['MTN', 'VODAFONE', 'AIRTEL-TIGO', 'MTN MOMO', 'TIGO', 'AIRTEL', 'TELECEL']);

function receivingModeOf(idType: string | null, hasMomoNumber: boolean): 'CASH' | 'MOMO' {
  const t = (idType ?? '').trim().toUpperCase();
  if (MOMO_CHANNELS.has(t)) return 'MOMO';
  // Blank ID_Type is common; fall back to whether the name carries a number.
  if (!t && hasMomoNumber) return 'MOMO';
  return 'CASH';
}

/** "CHARLES NEWMAN 0244767649" → { name, momo } */
const TRAILING_NUMBER = /^(.*?)[\s,\-–—:]*(\d[\d\s\-]{7,})\s*$/;

function splitRecipient(raw: string): { name: string; momo: string | null } {
  const text = tidyName(raw);
  const m = text.match(TRAILING_NUMBER);
  if (!m) return { name: text, momo: null };
  const name = tidyName(m[1]);
  const { value } = normaliseMomoNumber(m[2]);
  // A number with no name in front of it is more likely a mangled row than a payout.
  if (!name) return { name: text, momo: null };
  return { name, momo: value };
}

function money(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function utcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

function isoDay(d: Date): string {
  return utcDay(d).toISOString().slice(0, 10);
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
  if (!CONFIRM) console.log('DRY RUN — nothing will be written. Pass --confirm to apply.\n');

  for (const v of ['LEGACY_DB_SERVER', 'LEGACY_DB_NAME', 'LEGACY_DB_USER', 'LEGACY_DB_PASS']) {
    if (!process.env[v]) throw new Error(`Missing ${v} in the environment.`);
  }

  // ── Destination prerequisites ──────────────────────────────────────────────
  const branch = await prisma.receivingPoint.findUnique({
    where: { code: BRANCH_CODE },
    select: { id: true, code: true, name: true },
  });
  if (!branch) throw new Error(`Receiving point "${BRANCH_CODE}" not found.`);

  const actor = await prisma.user.findFirst({
    where: { role: 'SUPER_ADMIN', isActive: true },
    select: { id: true, firstName: true, lastName: true },
    orderBy: { createdAt: 'asc' },
  });
  if (!actor) throw new Error('No active SUPER_ADMIN to own the migrated records.');

  console.log(`Target branch : ${branch.name} (${branch.code})`);
  console.log(`Recorded by   : ${actor.firstName} ${actor.lastName}`);
  console.log(`Scope         : ${YEAR ? `year ${YEAR}` : 'all years'}\n`);

  // ── Pull the source ────────────────────────────────────────────────────────
  const pool = await sql.connect({
    server: process.env.LEGACY_DB_SERVER!,
    database: process.env.LEGACY_DB_NAME!,
    user: process.env.LEGACY_DB_USER!,
    password: process.env.LEGACY_DB_PASS!,
    port: Number(process.env.LEGACY_DB_PORT ?? 1433),
    options: { encrypt: false, trustServerCertificate: true, enableArithAbort: true },
    connectionTimeout: 30_000,
    requestTimeout: 300_000,
  });

  // One delivery row per transaction — the handful with several collapse to the
  // earliest, which is the one that actually settled the transaction.
  const rows: LegacyRow[] = (
    await pool.request().query(`
      SELECT r.TransAuto, r.TransDate, r.Sender, r.Recipient,
             CAST(r.CAN_Amount AS float) AS CAN_Amount,
             CAST(r.Amount AS float)     AS Amount,
             r.Delivered, r.Returned, r.Inputer AS EnteredBy,
             d.DeliveryDate, d.ID_Type, d.Inputer AS DeliveredBy, d.ReceivedBy, d.ReceiptNo
      FROM petros_MoneyRec_utbl r
      OUTER APPLY (
        SELECT TOP 1 x.DeliveryDate, x.ID_Type, x.Inputer, x.ReceivedBy, x.ReceiptNo
        FROM petros_MoneyDelivered_utbl x
        WHERE x.TransAuto = r.TransAuto
        ORDER BY x.DeliveryDate ASC, x.DeliveryTransAuto ASC
      ) d
      ${YEAR ? `WHERE YEAR(r.TransDate) = ${Number(YEAR)}` : ''}
      ORDER BY r.TransAuto
    `)
  ).recordset as LegacyRow[];
  await pool.close();

  console.log(`Source rows fetched: ${rows.length.toLocaleString()}\n`);

  // ── Skip anything already migrated ─────────────────────────────────────────
  const existing = await prisma.transaction.findMany({
    where: { notes: { startsWith: MARKER_PREFIX } },
    select: { notes: true },
  });
  const done = new Set<number>();
  for (const t of existing) {
    const m = t.notes?.match(MARKER_RE);
    if (m) done.add(Number(m[1]));
  }
  if (done.size) console.log(`Already migrated, will skip: ${done.size.toLocaleString()}\n`);

  const pending = rows.filter((r) => !done.has(r.TransAuto));
  if (pending.length === 0) {
    console.log('Nothing left to migrate.');
    return;
  }

  // ── Look-alikes already in the system (any branch) ─────────────────────────
  // Same business date + sender + receiver + CAD. A transfer entered in two
  // branches' systems (e.g. re-routed and paid elsewhere) shows up here.
  const looseName = (s: string | null | undefined) =>
    tidyName((s ?? '').replace(/[\d+\-]{7,}.*$/, '')).toUpperCase();
  const lookKey = (day: string, sender: string, receiver: string, cad: number) =>
    `${day}|${looseName(sender)}|${looseName(receiver)}|${money(cad).toFixed(2)}`;
  const dayList = [...new Set(pending.map((r) => isoDay(r.TransDate)))];
  const lookAlikes = new Map<string, { id: string; code: string; branch: string; status: string; subPayments: number }>();
  for (let i = 0; i < dayList.length; i += 200) {
    const days = dayList.slice(i, i + 200).map((d) => new Date(`${d}T00:00:00.000Z`));
    const rowsOnDays = await prisma.transaction.findMany({
      where: { transactionDate: { in: days }, status: { not: 'CANCELLED' } },
      select: {
        id: true, transactionCode: true, status: true, transactionDate: true, cadAmount: true,
        _count: { select: { subPayments: true } },
        receivingPoint: { select: { code: true } },
        sender: { select: { firstName: true, lastName: true } },
        receiver: { select: { firstName: true, lastName: true } },
      },
    });
    for (const t of rowsOnDays) {
      lookAlikes.set(
        lookKey(
          t.transactionDate.toISOString().slice(0, 10),
          `${t.sender.firstName} ${t.sender.lastName}`,
          t.receiver ? `${t.receiver.firstName} ${t.receiver.lastName}` : '',
          Number(t.cadAmount)
        ),
        { id: t.id, code: t.transactionCode, branch: t.receivingPoint.code, status: t.status, subPayments: t._count.subPayments }
      );
    }
  }

  // ── One exchange rate per business day (modal implied rate) ────────────────
  const ratesByDay = new Map<string, Map<number, number>>();
  for (const r of pending) {
    if (!(r.CAN_Amount > 0) || !(r.Amount > 0)) continue;
    const day = isoDay(r.TransDate);
    const rate = Math.round((r.Amount / r.CAN_Amount) * 10000) / 10000;
    if (!ratesByDay.has(day)) ratesByDay.set(day, new Map());
    const counts = ratesByDay.get(day)!;
    counts.set(rate, (counts.get(rate) ?? 0) + 1);
  }
  const dayRate = new Map<string, number>();
  for (const [day, counts] of ratesByDay) {
    let best = 0, bestRate = 0;
    for (const [rate, n] of counts) if (n > best) { best = n; bestRate = rate; }
    dayRate.set(day, bestRate);
  }

  // A few legacy days hold a single row with a zero CAD amount, so no rate can be
  // derived from them. Borrow the nearest day that has one rather than drop the
  // transaction — the GHS figure is real and the row still belongs in the history.
  const ratedDays = [...dayRate.keys()].sort();
  const nearestRate = (day: string): number => {
    if (dayRate.has(day)) return dayRate.get(day)!;
    let closest = ratedDays[0];
    let bestGap = Infinity;
    const target = Date.parse(day);
    for (const d of ratedDays) {
      const gap = Math.abs(Date.parse(d) - target);
      if (gap < bestGap) { bestGap = gap; closest = d; }
    }
    return closest ? dayRate.get(closest)! : 0;
  };
  for (const r of pending) {
    const day = isoDay(r.TransDate);
    if (!dayRate.has(day)) dayRate.set(day, nearestRate(day));
  }

  const existingRates = await prisma.exchangeRate.findMany({ select: { id: true, date: true } });
  const rateIdByDay = new Map<string, string>();
  for (const r of existingRates) rateIdByDay.set(r.date.toISOString().slice(0, 10), r.id);

  const newRates: Prisma.ExchangeRateCreateManyInput[] = [];
  for (const [day, rate] of dayRate) {
    if (rateIdByDay.has(day)) continue;
    const id = randomUUID();
    rateIdByDay.set(day, id);
    newRates.push({
      id,
      date: new Date(`${day}T00:00:00.000Z`),
      cadToGhs: new Prisma.Decimal(rate.toFixed(4)),
      setBy: actor.id,
      setByName: 'Legacy migration',
      isActive: false,
    });
  }

  // ── Existing senders / receivers ───────────────────────────────────────────
  const senderByName = new Map<string, string>();
  for (const s of await prisma.sender.findMany({ select: { id: true, firstName: true, lastName: true } })) {
    const k = nameKey(`${s.firstName} ${s.lastName}`);
    if (!senderByName.has(k)) senderByName.set(k, s.id);
  }
  const receiverByKey = new Map<string, string>();
  for (const r of await prisma.receiver.findMany({ select: { id: true, firstName: true, lastName: true, senderId: true } })) {
    const k = `${r.senderId}::${nameKey(`${r.firstName} ${r.lastName}`)}`;
    if (!receiverByKey.has(k)) receiverByKey.set(k, r.id);
  }

  // Codes are day-scoped and 1000 wide; reserve what the database already holds.
  const usedCodes = new Set(
    (await prisma.transaction.findMany({ select: { transactionCode: true } })).map((t) => t.transactionCode)
  );

  // ── Build everything in memory ─────────────────────────────────────────────
  const newSenders: Prisma.SenderCreateManyInput[] = [];
  const newReceivers: Prisma.ReceiverCreateManyInput[] = [];
  const newTransactions: Prisma.TransactionCreateManyInput[] = [];

  const stats = { paid: 0, cancelled: 0, unpaid: 0, momo: 0, cash: 0, badCad: 0, noName: 0, codeFail: 0, duplicates: 0, skippedDuplicates: 0 };
  const previewRows: string[][] = [];
  const duplicates: Array<{ transAuto: number; day: string; sender: string; receiver: string; cad: number; status: string; match: string }> = [];
  const unpaidRows: Array<{ transAuto: number; day: string; sender: string; receiver: string; cad: number; ghs: number }> = [];
  let sendersReused = 0;
  const closeElsewhere: Array<{ id: string; code: string; branch: string; transAuto: number }> = [];

  for (const r of pending) {
    const day = isoDay(r.TransDate);
    const rateId = rateIdByDay.get(day);
    if (!rateId) { stats.codeFail++; continue; }   // day had no usable rate at all

    // Sender
    const senderRaw = tidyName(r.Sender ?? '') || 'UNKNOWN SENDER';
    if (!tidyName(r.Sender ?? '')) stats.noName++;
    const sKey = nameKey(senderRaw);
    let senderId = senderByName.get(sKey);
    if (senderId && !newSenders.some((n) => n.id === senderId)) sendersReused++;
    if (!senderId) {
      senderId = randomUUID();
      const { firstName, lastName } = splitName(senderRaw);
      newSenders.push({ id: senderId, firstName, lastName, phone: '', country: 'Canada', createdById: actor.id });
      senderByName.set(sKey, senderId);
    }

    // Receiver (+ momo number carried in the name)
    const { name: recipName, momo } = splitRecipient(r.Recipient ?? '');
    const receiverName = recipName || 'UNKNOWN RECIPIENT';
    const mode = receivingModeOf(r.ID_Type, Boolean(momo));
    mode === 'MOMO' ? stats.momo++ : stats.cash++;

    const rKey = `${senderId}::${nameKey(receiverName)}`;
    let receiverId = receiverByKey.get(rKey);
    if (!receiverId) {
      receiverId = randomUUID();
      const { firstName, lastName } = splitName(receiverName);
      newReceivers.push({
        id: receiverId, firstName, lastName, senderId,
        phone: momo ?? '',
        preferredMethod: mode,
        momoNumber: mode === 'MOMO' ? momo : null,
      });
      receiverByKey.set(rKey, receiverId);
    }

    // Amounts — 170 legacy rows carry a non-positive CAD figure.
    const cad = money(r.CAN_Amount);
    const ghs = money(r.Amount);
    if (!(cad > 0)) stats.badCad++;
    const effectiveRate = cad > 0 ? ghs / cad : (dayRate.get(day) ?? 0);

    // Status
    let status: 'PAID' | 'CANCELLED' | 'SYNCED';
    if (r.Returned === 1) { status = 'CANCELLED'; }
    else if (r.Delivered === 1) { status = 'PAID'; }
    else { status = 'SYNCED'; }

    // Already in the system (any branch)?
    const look = lookAlikes.get(lookKey(day, senderRaw, receiverName, cad));
    if (look) {
      stats.duplicates++;
      duplicates.push({
        transAuto: r.TransAuto, day, sender: senderRaw, receiver: receiverName, cad, status,
        match: `${look.code} (${look.branch}, ${look.status})`,
      });
      if (SKIP_DUPLICATES) {
        stats.skippedDuplicates++;
        previewRows.push([String(r.TransAuto), day, senderRaw, receiverName, cad.toFixed(2), ghs.toFixed(2), status, mode, momo ?? '', `SKIPPED — matches ${look.code} (${look.branch})`]);
        continue;
      }
    }
    let resolution: string | null = null;
    if (look && RESOLVE_DUPLICATES) {
      const lookOpen = look.status === 'SYNCED' && look.subPayments === 0;
      if (status === 'SYNCED' && look.status === 'PAID') {
        status = 'CANCELLED';
        resolution = `paid at ${look.branch} as ${look.code}`;
      } else if (status === 'PAID' && lookOpen) {
        closeElsewhere.push({ id: look.id, code: look.code, branch: look.branch, transAuto: r.TransAuto });
        resolution = `also recorded at ${look.branch} as ${look.code} — that open copy is closed`;
      } else if (status === 'PAID' && look.status === 'PAID') {
        resolution = `also recorded and paid at ${look.branch} as ${look.code}`;
      } else {
        resolution = `also recorded at ${look.branch} as ${look.code} (${look.status})`;
      }
    }
    if (status === 'CANCELLED') stats.cancelled++;
    else if (status === 'PAID') stats.paid++;
    else {
      stats.unpaid++;
      unpaidRows.push({ transAuto: r.TransAuto, day, sender: senderRaw, receiver: receiverName, cad, ghs });
    }
    previewRows.push([
      String(r.TransAuto), day, senderRaw, receiverName, cad.toFixed(2), ghs.toFixed(2), status, mode, momo ?? '',
      [resolution ?? (look ? `possible duplicate of ${look.code} (${look.branch})` : ''), cad > 0 ? '' : 'non-positive CAD'].filter(Boolean).join('; '),
    ]);

    // Code
    let code = '';
    const bd = utcDay(r.TransDate);
    for (let i = 0; i < 4000; i++) {
      const c = generateTransactionCode(bd, 'STANDARD', generateShortTransactionCode(bd));
      if (!usedCodes.has(c)) { code = c; usedCodes.add(c); break; }
    }
    if (!code) { stats.codeFail++; continue; }

    const note = [
      markerOf(r.TransAuto),
      `migrated from Petros MoneyRec`,
      r.ReceiptNo ? `receipt ${String(r.ReceiptNo).trim()}` : null,
      r.DeliveredBy ? `paid by ${String(r.DeliveredBy).trim()}` : null,
      BRANCH_CODE === 'ACCRA'
        ? `branch not recorded in source — assigned ${branch.code}`
        : `from the ${branch.code} branch database`,
      cad > 0 ? null : 'source CAD amount was not positive',
      resolution,
    ].filter(Boolean).join(' · ');

    newTransactions.push({
      id: randomUUID(),
      transactionCode: code,
      codeType: 'STANDARD',
      senderId,
      receiverId,
      cadAmount: new Prisma.Decimal(cad.toFixed(2)),
      ghsAmount: new Prisma.Decimal(ghs.toFixed(2)),
      exchangeRateId: rateId,
      exchangeRateUsed: new Prisma.Decimal(effectiveRate.toFixed(4)),
      paymentMethod: 'CASH',
      amountPaidCAD: new Prisma.Decimal(cad > 0 ? cad.toFixed(2) : '0'),
      amountPendingCAD: new Prisma.Decimal(0),
      receivingMode: mode,
      receivingPointId: branch.id,
      momoNumber: mode === 'MOMO' ? momo : null,
      momoName: mode === 'MOMO' ? receiverName : null,
      status,
      syncedToReceiving: true,
      syncedAt: r.TransDate,
      paidAt: status === 'PAID' ? (r.DeliveryDate ?? r.TransDate) : null,
      paidByName: status === 'PAID' && r.DeliveredBy ? String(r.DeliveredBy).trim() : null,
      transactionDate: bd,
      createdAt: r.TransDate,
      notes: note,
      createdById: actor.id,
    });
  }

  // ── Report ─────────────────────────────────────────────────────────────────
  console.log('Prepared:');
  console.log(`  transactions   ${newTransactions.length.toLocaleString()}`);
  console.log(`  new senders    ${newSenders.length.toLocaleString()}`);
  console.log(`  new receivers  ${newReceivers.length.toLocaleString()}`);
  console.log(`  new day-rates  ${newRates.length.toLocaleString()}`);
  console.log(`\n  status  paid ${stats.paid.toLocaleString()} · cancelled ${stats.cancelled.toLocaleString()} · unpaid ${stats.unpaid.toLocaleString()}`);
  console.log(`  mode    momo ${stats.momo.toLocaleString()} · cash ${stats.cash.toLocaleString()}`);
  console.log(`  flags   non-positive CAD ${stats.badCad} · blank sender ${stats.noName} · skipped ${stats.codeFail}`);
  console.log(`  senders reused from existing records: ${sendersReused.toLocaleString()} rows`);
  const sum = (f: (t: Prisma.TransactionCreateManyInput) => unknown) =>
    newTransactions.reduce((s, t) => s + Number(f(t)), 0);
  console.log(`  totals  CAD ${sum((t) => t.cadAmount).toLocaleString()} · GHS ${sum((t) => t.ghsAmount).toLocaleString()}`);
  const dates = newTransactions.map((t) => (t.transactionDate as Date).toISOString().slice(0, 10)).sort();
  if (dates.length) console.log(`  dates   ${dates[0]} → ${dates[dates.length - 1]}`);

  console.log(`\nLook-alikes already in the system (date + sender + receiver + CAD): ${duplicates.length}` +
    (SKIP_DUPLICATES ? ' — SKIPPED' : RESOLVE_DUPLICATES ? ' — RESOLVED (see flag column / notes)' : ' — pass --skip-duplicates or --resolve-duplicates'));
  for (const d of duplicates) {
    console.log(`  [${d.transAuto}] ${d.day} ${d.sender} → ${d.receiver} CAD ${d.cad} (${d.status}) == ${d.match}`);
  }

  if (closeElsewhere.length) {
    console.log(`\nOpen copies elsewhere that will be CLOSED (paid at ${branch.code}): ${closeElsewhere.length}`);
    for (const c of closeElsewhere) console.log(`  ${c.code} (${c.branch}) ← paid at ${branch.code} as legacy ${c.transAuto}`);
  }

  const unpaidGhs = unpaidRows.reduce((s, u) => s + u.ghs, 0);
  console.log(`\nUnpaid (will land as SYNCED, payable at ${branch.code}): ${unpaidRows.length} · GHS ${unpaidGhs.toLocaleString()}` +
    (FUND_PAYABLE ? ` — PAYABLE-GHS-${branch.id.substring(0, 8)} will be credited with this total` : ' — pass --fund-payable so tellers can pay them'));
  for (const u of unpaidRows) console.log(`  [${u.transAuto}] ${u.day} ${u.sender} → ${u.receiver} CAD ${u.cad} GHS ${u.ghs}`);

  const csvCell = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  const csvPath = `legacy-preview-${BRANCH_CODE}.csv`;
  writeFileSync(
    csvPath,
    [['old_id', 'date', 'sender', 'receiver', 'cad', 'ghs', 'status', 'mode', 'momo', 'flag'], ...previewRows]
      .map((r) => r.map(csvCell).join(','))
      .join('\n')
  );
  console.log(`\nEvery row written to ${csvPath}`);

  if (!CONFIRM) {
    console.log('\nDry run complete — pass --confirm to write.');
    return;
  }

  // ── Write ──────────────────────────────────────────────────────────────────
  // Parents before children; chunked so no single statement is enormous.
  const chunk = <T,>(a: T[], n: number) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));

  console.log('\nWriting…');
  for (const c of chunk(newRates, BATCH)) await prisma.exchangeRate.createMany({ data: c, skipDuplicates: true });
  console.log(`  rates      ${newRates.length.toLocaleString()}`);
  for (const c of chunk(newSenders, BATCH)) await prisma.sender.createMany({ data: c, skipDuplicates: true });
  console.log(`  senders    ${newSenders.length.toLocaleString()}`);
  for (const c of chunk(newReceivers, BATCH)) await prisma.receiver.createMany({ data: c, skipDuplicates: true });
  console.log(`  receivers  ${newReceivers.length.toLocaleString()}`);

  let written = 0;
  for (const c of chunk(newTransactions, BATCH)) {
    await prisma.transaction.createMany({ data: c, skipDuplicates: true });
    written += c.length;
    process.stdout.write(`\r  transactions ${written.toLocaleString()} / ${newTransactions.length.toLocaleString()}`);
  }
  console.log('\n');

  await prisma.auditLog.create({
    data: {
      userId: actor.id,
      userName: `${actor.firstName} ${actor.lastName}`,
      userRole: 'SUPER_ADMIN',
      action: 'MIGRATE_LEGACY_REMITTANCE',
      entity: 'Migration',
      entityId: `petros-${YEAR ?? 'all'}-${BRANCH_CODE}`,
      changes: {
        source: 'petros_MoneyRec_utbl + petros_MoneyDelivered_utbl',
        branch: branch.code, year: YEAR ?? 'all',
        transactions: newTransactions.length,
        senders: newSenders.length, receivers: newReceivers.length, rates: newRates.length,
        ...stats,
      },
    },
  });

  // ── Close open copies elsewhere that this branch actually paid ─────────────
  for (const c of closeElsewhere) {
    const res = await prisma.transaction.updateMany({
      where: { id: c.id, status: 'SYNCED', subPayments: { none: {} } },
      data: { status: 'CANCELLED' },
    });
    if (res.count) {
      const t = await prisma.transaction.findUnique({ where: { id: c.id }, select: { notes: true } });
      await prisma.transaction.update({
        where: { id: c.id },
        data: { notes: [t?.notes, `Closed: paid at ${branch.code} (${markerOf(c.transAuto)})`].filter(Boolean).join(' · ') },
      });
      await prisma.auditLog.create({
        data: {
          userId: actor.id, userName: `${actor.firstName} ${actor.lastName}`, userRole: 'SUPER_ADMIN',
          action: 'CLOSE_DUPLICATE_LEGACY', entity: 'Transaction', entityId: c.id,
          changes: { code: c.code, branch: c.branch, paidAt: branch.code, legacy: c.transAuto },
        },
      });
      console.log(`  closed ${c.code} (${c.branch}) — paid at ${branch.code}`);
    }
  }

  // ── Fund the branch payable for the unpaid rows (once per branch) ──────────
  if (FUND_PAYABLE) await fundPayable(branch, actor);

  console.log('Done. No journal entries or ledger movements were created' + (FUND_PAYABLE ? ' apart from the branch payable allocation.' : '.'));
}

async function fundPayable(
  branch: { id: string; code: string; name: string },
  actor: { id: string; firstName: string; lastName: string }
) {
  const auditKey = `legacy-payable-${branch.code}`;
  const already = await prisma.auditLog.findFirst({ where: { action: 'LEGACY_PAYABLE_FUNDED', entityId: auditKey } });
  if (already) { console.log(`  payable already funded for legacy ${branch.code} rows — skipped`); return; }

  const agg = await prisma.transaction.aggregate({
    where: { receivingPointId: branch.id, status: 'SYNCED', notes: { startsWith: MARKER_PREFIX } },
    _sum: { ghsAmount: true },
    _count: true,
  });
  const totalGhs = money(Number(agg._sum.ghsAmount ?? 0));
  if (!(totalGhs > 0)) { console.log('  no unpaid legacy rows — payable not touched'); return; }

  const today = utcDay(new Date());
  const closed = await prisma.accountingPeriod.findFirst({
    where: { periodYear: today.getUTCFullYear(), periodMonth: today.getUTCMonth() + 1, status: { not: 'OPEN' } },
    select: { status: true },
  });
  if (closed) throw new Error(`Accounting period ${isoDay(today).slice(0, 7)} is ${closed.status} — cannot fund the payable.`);

  const payableCode = `PAYABLE-GHS-${branch.id.substring(0, 8)}`;
  await prisma.$transaction(async (tx) => {
    const equity = await tx.ledgerAccount.findUnique({ where: { accountCode: 'EQUITY-RETAINED-GHS' }, select: { id: true } });
    if (!equity) throw new Error('Ledger account EQUITY-RETAINED-GHS is missing — run the seed first.');
    let payable = await tx.ledgerAccount.findUnique({ where: { accountCode: payableCode }, select: { id: true } });
    if (!payable) {
      payable = await tx.ledgerAccount.create({
        data: {
          accountCode: payableCode,
          accountName: 'Remittance Payable — GHS',
          accountType: 'LIABILITY',
          accountGroup: '4000',
          accountNumber: '4100',
          currency: 'GHS',
          receivingPointId: branch.id,
          balance: 0,
          isActive: true,
        },
        select: { id: true },
      });
    }
    // SYNC_ALLOCATION — Dr EQUITY-RETAINED-GHS | Cr PAYABLE-GHS-{branch}
    const journal = await tx.journalEntry.create({
      data: {
        journalDate: today,
        reference: `LEGACY-${branch.code}-UNPAID`,
        description: `Legacy ${branch.code} unpaid transfers — GHS payable to ${branch.name}`,
        entryType: 'SYNC_ALLOCATION',
        status: 'POSTED',
        receivingPointId: branch.id,
        createdById: actor.id,
      },
      select: { id: true },
    });
    await tx.journalLine.createMany({
      data: [
        { journalEntryId: journal.id, accountId: equity.id, debit: new Prisma.Decimal(totalGhs.toFixed(2)), credit: new Prisma.Decimal(0), currency: 'GHS', description: 'Head-office funds allocated' },
        { journalEntryId: journal.id, accountId: payable.id, debit: new Prisma.Decimal(0), credit: new Prisma.Decimal(totalGhs.toFixed(2)), currency: 'GHS', description: 'GHS payable to receiving branch' },
      ],
    });
    await tx.ledgerAccount.update({ where: { id: payable.id }, data: { balance: { increment: totalGhs } } });
    await tx.ledgerAccount.update({ where: { id: equity.id }, data: { balance: { decrement: totalGhs } } });
    await tx.auditLog.create({
      data: {
        userId: actor.id, userName: `${actor.firstName} ${actor.lastName}`, userRole: 'SUPER_ADMIN',
        action: 'LEGACY_PAYABLE_FUNDED', entity: 'LedgerAccount', entityId: auditKey,
        changes: { payableCode, totalGhs, transactions: agg._count, journalId: journal.id },
      },
    });
  });
  console.log(`  ${payableCode} credited GHS ${totalGhs.toLocaleString()} for ${agg._count} unpaid legacy transfer(s)`);
}

main()
  .catch((e) => { console.error('\nMIGRATION FAILED:', e.message); process.exit(1); })
  .finally(() => prisma.$disconnect());
