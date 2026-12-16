import { NextRequest } from 'next/server';
import { z } from 'zod';
import { successResponse, errorResponse } from '@/lib/utils/api-response';
import { requirePermission } from '@/lib/auth/permissions';
import { TransactionService } from '@/lib/services/transaction.service';
import prisma from '@/lib/db/prisma';

export const dynamic = 'force-dynamic';

// The page sends large selections in batches (BULK_DISBURSE_BATCH in the
// client); this is only an upper bound per request.
const bulkSchema = z.object({
  transactionIds: z.array(z.string().uuid()).min(1).max(50),
});

// A request may run for a while: payments go one at a time (see below).
export const maxDuration = 120;

const transactionService = new TransactionService();

// POST /api/transactions/bulk-disburse
export async function POST(request: NextRequest) {
  try {
    const check = await requirePermission(request, 'MARK_PAID');
    if (check.denied) return check.response;
    const userId = check.ctx.userId;
    const receivingPointId = check.ctx.receivingPointId;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { firstName: true, lastName: true },
    });
    if (!user) return errorResponse('User not found', 404);
    const tellerName = `${user.firstName} ${user.lastName}`;

    const body = await request.json();
    const { transactionIds } = bulkSchema.parse(body);

    // Guard: reject any multi-receiver transactions upfront — they require the
    // dedicated /multi-receiver/disburse flow and cannot be bulk-disbursed.
    const multiReceiverTxs = await prisma.transaction.findMany({
      where: {
        id: { in: transactionIds },
        OR: [
          { receiversDeferred: true },
          { transactionReceivers: { some: {} } },
        ],
      },
      select: { id: true },
    });

    const blockedIds = new Set(multiReceiverTxs.map((t) => t.id));
    const eligibleIds = transactionIds.filter((id) => !blockedIds.has(id));

    // Pay one at a time. Every payment by this teller locks the same till row,
    // so running them in parallel gained nothing: each one held a pooled DB
    // connection while queueing on that lock, the pool ran dry, and everything
    // past roughly the 20th selection failed. In sequence each takes ~1 s and
    // none starves. Each markAsPaid is atomic; one failure does not stop the rest.
    const succeededIds: string[] = [];
    const failedItems: Array<{ id: string; error: string }> = [];

    for (const id of eligibleIds) {
      try {
        await transactionService.markAsPaid(id, userId, tellerName, receivingPointId);
        succeededIds.push(id);
      } catch (error) {
        failedItems.push({ id, error: error instanceof Error ? error.message : 'Failed' });
      }
    }

    // Add blocked multi-receiver transactions as explicit failures
    blockedIds.forEach((id) => {
      failedItems.push({ id, error: 'Multi-receiver — use Multi-Disburse action' });
    });

    // markAsPaid already writes a MARK_TRANSACTION_PAID entry per payment; one
    // summary entry records that they were paid as a bulk batch.
    if (succeededIds.length > 0 || failedItems.length > 0) {
      await prisma.auditLog.create({
        data: {
          userId,
          userName: tellerName,
          action: 'BULK_DISBURSE',
          entity: 'Transaction',
          entityId: succeededIds[0] ?? failedItems[0].id,
          changes: JSON.parse(JSON.stringify({
            succeeded: succeededIds,
            failed: failedItems,
          })),
        },
      });
    }

    const results = [
      ...succeededIds.map((id) => ({ id, success: true })),
      ...failedItems.map(({ id, error }) => ({ id, success: false, error })),
    ];

    const succeeded = succeededIds.length;
    const failed = failedItems.length;

    return successResponse(
      { results, succeeded, failed },
      `${succeeded} transaction${succeeded !== 1 ? 's' : ''} disbursed${failed > 0 ? `, ${failed} failed` : ''}`
    );
  } catch (error) {
    console.error('Bulk disburse error:', error);
    const message = error instanceof Error ? error.message : 'Bulk disburse failed';
    return errorResponse(message);
  }
}
