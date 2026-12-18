/**
 * GET /api/receiving/teller-report?from=YYYY-MM-DD&to=YYYY-MM-DD[&tellerId=]
 *
 * Everything that moved through one teller's till over a period: payouts (full,
 * partial, multi-receiver), payout reversals, cash in from the vault or bank,
 * cash returned to the vault, and reconciliation adjustments.
 *
 * Built from the till's ledger entries — the same records the till balance is
 * kept from — so the opening balance, the rows and the closing balance always
 * agree with the till.
 *
 * A teller only ever sees their own till. Branch admins / managers (anyone with
 * VIEW_LEDGER_STATEMENT) choose a teller in their branch.
 */

import { NextRequest } from 'next/server';
import { successResponse, errorResponse } from '@/lib/utils/api-response';
import { requirePermission } from '@/lib/auth/permissions';
import prisma from '@/lib/db/prisma';

export const dynamic = 'force-dynamic';

export type TellerReportCategory =
  | 'PAYOUT'
  | 'PARTIAL'
  | 'MULTI'
  | 'REVERSAL'
  | 'FROM_VAULT'
  | 'FROM_BANK'
  | 'FROM_TELLER'
  | 'TO_VAULT'
  | 'TO_BANK'
  | 'TO_TELLER'
  | 'ADJUSTMENT'
  | 'OTHER';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_ROWS = 10_000;

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const from = searchParams.get('from') ?? '';
    const to = searchParams.get('to') ?? '';
    if (!DATE_RE.test(from) || !DATE_RE.test(to)) {
      return errorResponse('Choose a valid period (from and to dates).', 400);
    }
    if (from > to) return errorResponse('The start date is after the end date.', 400);

    const userId = request.headers.get('x-user-id')!;
    const role = request.headers.get('x-user-role')!;
    const scopedBranchId = request.headers.get('x-receiving-point-id');
    const isTeller = role === 'TELLER';

    // Which tills may this user look at?
    let tellers: Array<{ id: string; name: string; tillId: string }> = [];
    if (isTeller) {
      const till = await prisma.ledgerAccount.findFirst({
        where: { accountType: 'TELLER_TILL', userId },
        select: { id: true, user: { select: { id: true, firstName: true, lastName: true } } },
      });
      if (!till?.user) return errorResponse('No till is set up for your account yet.', 404);
      tellers = [{ id: till.user.id, name: `${till.user.firstName} ${till.user.lastName}`, tillId: till.id }];
    } else {
      const check = await requirePermission(request, 'VIEW_LEDGER_STATEMENT');
      if (check.denied) return check.response;
      const tills = await prisma.ledgerAccount.findMany({
        where: {
          accountType: 'TELLER_TILL',
          userId: { not: null },
          ...(scopedBranchId ? { user: { receivingPointId: scopedBranchId } } : {}),
        },
        select: {
          id: true,
          user: { select: { id: true, firstName: true, lastName: true, receivingPoint: { select: { name: true } } } },
        },
      });
      tellers = tills
        .filter((t) => t.user)
        .map((t) => ({
          id: t.user!.id,
          name: `${t.user!.firstName} ${t.user!.lastName}` +
            (!scopedBranchId && t.user!.receivingPoint ? ` (${t.user!.receivingPoint.name})` : ''),
          tillId: t.id,
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
    }

    if (tellers.length === 0) {
      return successResponse({ tellers: [], teller: null, from, to, openingBalance: 0, closingBalance: 0, entries: [], truncated: false });
    }

    const requested = searchParams.get('tellerId');
    const teller = isTeller ? tellers[0] : tellers.find((t) => t.id === requested) ?? tellers[0];
    const tillId = teller.tillId;

    const start = new Date(from + 'T00:00:00.000Z');
    const end = new Date(to + 'T00:00:00.000Z');
    const touchesTill = { OR: [{ debitAccountId: tillId }, { creditAccountId: tillId }] };

    // Opening balance = everything booked to the till before the period.
    const [inBefore, outBefore, rows] = await Promise.all([
      prisma.ledgerEntry.aggregate({ where: { debitAccountId: tillId, entryDate: { lt: start } }, _sum: { amount: true } }),
      prisma.ledgerEntry.aggregate({ where: { creditAccountId: tillId, entryDate: { lt: start } }, _sum: { amount: true } }),
      prisma.ledgerEntry.findMany({
        where: { ...touchesTill, entryDate: { gte: start, lte: end } },
        orderBy: [{ entryDate: 'asc' }, { createdAt: 'asc' }],
        take: MAX_ROWS + 1,
        select: {
          id: true,
          amount: true,
          description: true,
          entryType: true,
          entryDate: true,
          createdAt: true,
          debitAccountId: true,
          debitAccount: { select: { accountType: true, accountName: true } },
          creditAccount: { select: { accountType: true, accountName: true } },
          enteredBy: { select: { firstName: true, lastName: true } },
          transaction: {
            select: {
              id: true,
              transactionCode: true,
              codeType: true,
              receivingMode: true,
              status: true,
              sender: { select: { firstName: true, lastName: true } },
              receiver: { select: { firstName: true, lastName: true, phone: true } },
              subPayments: { select: { ghsAmount: true, paidAt: true, receiverName: true, receivingMode: true } },
              _count: { select: { transactionReceivers: true } },
            },
          },
        },
      }),
    ]);

    const truncated = rows.length > MAX_ROWS;
    const openingBalance = Number(inBefore._sum.amount ?? 0) - Number(outBefore._sum.amount ?? 0);

    let balance = openingBalance;
    const entries = rows.slice(0, MAX_ROWS).map((e) => {
      const amount = Number(e.amount);
      const intoTill = e.debitAccountId === tillId;
      const other = intoTill ? e.creditAccount : e.debitAccount;
      const tx = e.transaction;

      let category: TellerReportCategory = 'OTHER';
      let mode: string | null = null;
      let receiverName = tx?.receiver ? `${tx.receiver.firstName} ${tx.receiver.lastName}`.trim() : '';

      if (e.entryType === 'DISBURSEMENT') {
        if (intoTill) {
          category = 'REVERSAL';
        } else if (tx && tx._count.transactionReceivers > 0) {
          category = 'MULTI';
        } else if (tx && tx.subPayments.length > 0) {
          category = 'PARTIAL';
          // The instalment this entry paid: same amount, closest in time.
          const match = tx.subPayments
            .filter((sp) => Math.abs(Number(sp.ghsAmount) - amount) < 0.005)
            .sort((a, b) =>
              Math.abs(a.paidAt.getTime() - e.createdAt.getTime()) - Math.abs(b.paidAt.getTime() - e.createdAt.getTime()))[0];
          if (match?.receiverName) receiverName = match.receiverName;
          mode = match?.receivingMode ?? null;
        } else {
          category = 'PAYOUT';
        }
        mode = mode ?? tx?.receivingMode ?? null;
      } else if (['TRANSFER', 'VAULT_TRANSFER', 'CASH_DEPOSIT', 'BANK_TRANSFER'].includes(e.entryType)) {
        if (other.accountType === 'COMPANY_VAULT') category = intoTill ? 'FROM_VAULT' : 'TO_VAULT';
        else if (other.accountType === 'BANK_CLEARING' || other.accountType === 'MOMO_CLEARING') category = intoTill ? 'FROM_BANK' : 'TO_BANK';
        else if (other.accountType === 'TELLER_TILL') category = intoTill ? 'FROM_TELLER' : 'TO_TELLER';
      } else if (e.entryType === 'RECONCILIATION' || e.entryType === 'TELLER_RECONCILIATION') {
        category = 'ADJUSTMENT';
      }

      balance += intoTill ? amount : -amount;

      return {
        id: e.id,
        entryDate: e.entryDate.toISOString().slice(0, 10),
        createdAt: e.createdAt.toISOString(),
        category,
        moneyIn: intoTill ? amount : 0,
        moneyOut: intoTill ? 0 : amount,
        balanceAfter: Math.round(balance * 100) / 100,
        description: e.description,
        counterparty: other.accountName,
        mode,
        codeType: tx?.codeType ?? null,
        transactionId: tx?.id ?? null,
        transactionCode: tx?.transactionCode ?? null,
        transactionStatus: tx?.status ?? null,
        senderName: tx?.sender ? `${tx.sender.firstName} ${tx.sender.lastName}`.trim() : '',
        receiverName,
        receiverPhone: tx?.receiver?.phone ?? '',
        enteredBy: `${e.enteredBy.firstName} ${e.enteredBy.lastName}`.trim(),
      };
    });

    return successResponse({
      tellers: tellers.map(({ id, name }) => ({ id, name })),
      teller: { id: teller.id, name: teller.name },
      from,
      to,
      openingBalance: Math.round(openingBalance * 100) / 100,
      // Only meaningful when nothing was cut off.
      closingBalance: Math.round(balance * 100) / 100,
      entries,
      truncated,
    });
  } catch (error) {
    console.error('Teller report error:', error);
    return errorResponse('Failed to load the teller report');
  }
}
