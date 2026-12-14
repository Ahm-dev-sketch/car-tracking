import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-guard';
import { withErrorHandling, ApiError } from '@/lib/errors';
import { prisma } from '@/lib/prisma';
import { getSignedStorageUrl, readLocalPrivateFile } from '@/server/storage/service';
import { isValidScopedEvidenceRef } from '@/lib/file-validation';

export const dynamic = 'force-dynamic';

export const GET = withErrorHandling(
  async (
    _req: NextRequest,
    context: { params: Promise<{ id: string; phase: string }> }
  ) => {
    const user = await getSessionUser();
    const { id, phase } = await context.params;

    if (!id || (phase !== 'start' && phase !== 'end')) {
      throw new ApiError(400, 'INVALID_PARAMS', 'Invalid trip id or evidence phase');
    }

    const trip = await prisma.trip.findUnique({
      where: { id },
      include: {
        driver: { select: { userId: true } },
        booking: { select: { userId: true } },
      },
    });

    if (!trip) {
      throw new ApiError(404, 'TRIP_NOT_FOUND', 'Trip not found');
    }

    const isAdmin = user.role === 'ADMIN';
    const isDriver = trip.driver.userId === user.id;
    const isOwner = trip.booking?.userId === user.id;

    if (!isAdmin && !isDriver && !isOwner) {
      throw new ApiError(403, 'FORBIDDEN', 'Access denied to trip evidence');
    }

    const storedUrl = phase === 'start' ? trip.startDashboardPhotoUrl : trip.endDashboardPhotoUrl;
    if (!storedUrl) {
      throw new ApiError(404, 'EVIDENCE_NOT_FOUND', 'Dashboard meter proof photo not found');
    }

    if (
      !isValidScopedEvidenceRef(storedUrl, {
        bookingId: trip.bookingId,
        tripId: trip.id,
        driverUserId: trip.driver.userId,
      })
    ) {
      throw new ApiError(403, 'INVALID_EVIDENCE_REF', 'Invalid or unauthorized evidence reference');
    }

    if (storedUrl.startsWith('/uploads/')) {
      const local = await readLocalPrivateFile('trip-evidence', storedUrl);
      if (!local) {
        throw new ApiError(404, 'EVIDENCE_NOT_FOUND', 'Evidence file not found');
      }
      const contentType =
        local.ext === '.png'
          ? 'image/png'
          : local.ext === '.webp'
          ? 'image/webp'
          : 'image/jpeg';
      return new NextResponse(new Uint8Array(local.buffer), {
        status: 200,
        headers: {
          'Content-Type': contentType,
          'Content-Disposition': `inline; filename="evidence-${phase}${local.ext || '.jpg'}"`,
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }

    const signedUrl = await getSignedStorageUrl('trip-evidence', storedUrl, 300);
    if (!signedUrl) {
      throw new ApiError(500, 'SIGNED_URL_FAILED', 'Failed to generate signed URL for evidence photo');
    }

    return NextResponse.redirect(signedUrl);
  }
);
