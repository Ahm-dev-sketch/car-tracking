import { NextRequest, NextResponse } from 'next/server';
import { withErrorHandling, ApiError } from '@/lib/errors';
import { getSessionUser, requireRole } from '@/lib/auth-guard';
import { getClientContext } from '@/lib/request-context';
import { extractIdempotencyKey, executeWithIdempotency } from '@/lib/idempotency';
import { manualAssignBookingSchema } from '@/lib/validation';
import * as dispatchService from '@/server/dispatch/service';
import { prisma } from '@/lib/prisma';

export const dynamic = 'force-dynamic';

export const POST = withErrorHandling(
  async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
    const user = await getSessionUser();
    requireRole(user, 'ADMIN');

    const { id: bookingId } = await params;
    const body = await req.json();
    const validated = manualAssignBookingSchema.parse(body);

    const ctx = getClientContext(req, user.id);
    const auditCtx = {
      actorUserId: user.id,
      ip: ctx.ip,
      userAgent: ctx.userAgent,
    };

    const idempotencyKey = extractIdempotencyKey(req);

    try {
      const outcome = await executeWithIdempotency({
        key: idempotencyKey,
        scope: `MANUAL_ASSIGN:${bookingId}`,
        userId: user.id,
        payload: body,
        execute: async () => {
          if (validated.assignments && validated.assignments.length > 0) {
            if (validated.assignments.length > 1) {
              const anchor = await prisma.booking.findUnique({
                where: { id: bookingId },
                select: { id: true, bookingGroupId: true },
              });
              if (!anchor) {
                throw new ApiError(404, 'BOOKING_NOT_FOUND', 'Booking not found');
              }
              const targetIds = validated.assignments.map((a) => a.bookingId);
              const targets = await prisma.booking.findMany({
                where: { id: { in: targetIds } },
                select: { id: true, bookingGroupId: true },
              });
              if (targets.length !== targetIds.length) {
                throw new ApiError(404, 'BOOKING_NOT_FOUND', 'One or more booking units were not found');
              }
              const mismatch = targets.some(
                (t) =>
                  !anchor.bookingGroupId ||
                  t.bookingGroupId !== anchor.bookingGroupId
              );
              if (mismatch) {
                throw new ApiError(
                  400,
                  'INVALID_BATCH_GROUP',
                  'Batch assignment hanya dapat dilakukan untuk unit dalam satu paket pesanan yang sama'
                );
              }
            }

            let assignedUnits;
            if (
              'manualAssignBookingBatch' in dispatchService &&
              typeof dispatchService.manualAssignBookingBatch === 'function'
            ) {
              assignedUnits = await dispatchService.manualAssignBookingBatch(
                user.id,
                validated.assignments,
                auditCtx
              );
            } else {
              assignedUnits = [];
              for (const item of validated.assignments) {
                const assigned = await dispatchService.manualAssignBooking(
                  user.id,
                  item.bookingId,
                  item.driverId,
                  auditCtx,
                  item.vehicleId
                );
                assignedUnits.push(assigned);
              }
            }

            return {
              status: 200,
              body: {
                success: true,
                data: assignedUnits[0],
                assignedUnits,
                assignedCount: assignedUnits.length,
              },
            };
          }

          const booking = await dispatchService.manualAssignBooking(
            user.id,
            bookingId,
            validated.driverId,
            auditCtx,
            validated.vehicleId
          );

          return {
            status: 200,
            body: {
              success: true,
              data: booking,
              assignedUnits: [booking],
              assignedCount: 1,
            },
          };
        },
      });

      return NextResponse.json(outcome.body, {
        status: outcome.status,
        headers: outcome.replayed ? { 'X-Idempotent-Replay': 'true' } : undefined,
      });
    } catch (err: unknown) {
      console.error('[Manual Assign Error]:', err);
      if (err instanceof ApiError) {
        throw err;
      }
      throw new ApiError(
        500,
        'MANUAL_ASSIGN_FAILED',
        'Gagal menugaskan driver secara manual karena kendala database'
      );
    }
  }
);
