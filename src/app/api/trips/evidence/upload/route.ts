import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { getSessionUser, requireRole } from '@/lib/auth-guard';
import { withErrorHandling, ApiError } from '@/lib/errors';
import { withRateLimit, RATE_LIMIT_CONFIG } from '@/lib/rate-limit';
import { prisma } from '@/lib/prisma';
import { uploadFileToStorage } from '@/server/storage/service';
import { matchesDeclaredTypeAndMagic } from '@/lib/file-validation';

export const dynamic = 'force-dynamic';

const MAX_FILE_SIZE = 5 * 1024 * 1024; // 5 MB
const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);

/**
 * Returns authoritative server timestamp so the in-app camera modal can compute
 * clock offset before rendering the permanent WIB watermark.
 */
export const GET = withErrorHandling(async () => {
  const user = await getSessionUser();
  requireRole(user, 'DRIVER', 'ADMIN');
  return NextResponse.json(
    { serverTime: new Date().toISOString() },
    { headers: { 'Cache-Control': 'no-store' } }
  );
});

export const POST = withRateLimit(
  withErrorHandling(async (req: NextRequest) => {
    const user = await getSessionUser();
    requireRole(user, 'DRIVER', 'ADMIN');

    let formData: FormData;
    try {
      formData = await req.formData();
    } catch {
      throw new ApiError(400, 'INVALID_FORM_DATA', 'Format unggahan foto harus multipart/form-data');
    }

    const file = formData.get('file');
    if (!file || typeof file === 'string' || !(file instanceof Blob)) {
      throw new ApiError(400, 'FILE_REQUIRED', 'Foto bukti meteran wajib dilampirkan');
    }

    if (file.size === 0 || file.size > MAX_FILE_SIZE) {
      throw new ApiError(
        400,
        'FILE_TOO_LARGE',
        'Ukuran foto tidak valid atau melebihi batas maksimal 5MB'
      );
    }

    const rawMime = (file.type || '').toLowerCase().trim();
    if (rawMime && !ALLOWED_MIME_TYPES.has(rawMime)) {
      throw new ApiError(
        400,
        'INVALID_FILE_TYPE',
        'Format foto harus JPEG, PNG, atau WebP'
      );
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    const detectedKind = matchesDeclaredTypeAndMagic(buffer, rawMime, '', ['jpeg', 'png', 'webp']);
    if (!detectedKind) {
      throw new ApiError(
        400,
        'INVALID_FILE_TYPE',
        'Format foto harus JPEG, PNG, atau WebP yang valid'
      );
    }
    const mimeType =
      detectedKind === 'png' ? 'image/png' : detectedKind === 'webp' ? 'image/webp' : 'image/jpeg';

    const rawPhase = String(formData.get('phase') || 'PRE_TRIP').toUpperCase();
    const phase = rawPhase === 'POST_TRIP' ? 'post-trip' : 'pre-trip';
    const bookingId = formData.get('bookingId')?.toString().trim() || null;
    const tripId = formData.get('tripId')?.toString().trim() || null;

    if (user.role === 'DRIVER') {
      const driver = await prisma.driver.findUnique({ where: { userId: user.id } });
      if (!driver) {
        throw new ApiError(404, 'DRIVER_NOT_FOUND', 'Profil driver tidak ditemukan');
      }
      if (tripId) {
        const trip = await prisma.trip.findUnique({
          where: { id: tripId },
          select: { driverId: true },
        });
        if (!trip || trip.driverId !== driver.id) {
          throw new ApiError(403, 'FORBIDDEN', 'Anda tidak memiliki akses ke perjalanan ini');
        }
      } else if (bookingId) {
        const booking = await prisma.booking.findUnique({
          where: { id: bookingId },
          select: { driverId: true },
        });
        if (!booking || booking.driverId !== driver.id) {
          throw new ApiError(403, 'FORBIDDEN', 'Anda tidak memiliki akses ke pesanan ini');
        }
      }
    }

    const ext =
      mimeType === 'image/png'
        ? '.png'
        : mimeType === 'image/webp'
          ? '.webp'
          : '.jpg';
    const folder = bookingId ? `booking-${bookingId}` : tripId ? `trip-${tripId}` : `user-${user.id}`;
    const filename = `${phase}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`;

    const result = await uploadFileToStorage({
      bucket: 'trip-evidence',
      folder,
      filename,
      buffer,
      contentType: mimeType,
      originalName: filename,
    });

    if (!result.success) {
      throw new ApiError(
        503,
        'STORAGE_UPLOAD_FAILED',
        result.error || 'Gagal menyimpan foto bukti ke storage'
      );
    }

    const storedRef = result.publicUrl || result.storagePath;
    return NextResponse.json(
      {
        data: {
          url: storedRef,
          storagePath: result.storagePath,
          storageProvider: result.storageProvider,
          capturedAt: new Date().toISOString(),
        },
      },
      { status: 201 }
    );
  }),
  RATE_LIMIT_CONFIG.DRIVER_SESSION
);
