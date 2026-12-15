import { NextRequest, NextResponse } from 'next/server';
import { BookingStatus } from '@prisma/client';
import path from 'path';
import crypto from 'crypto';
import { getSessionUser } from '@/lib/auth-guard';
import { getClientContext } from '@/lib/request-context';
import { withRateLimit, RATE_LIMIT_CONFIG } from '@/lib/rate-limit';
import { prisma } from '@/lib/prisma';
import { logAuditEvent } from '@/server/audit';
import { notifyAdmins } from '@/server/notifications/service';
import { publishEvent } from '@/server/realtime/hub';
import { uploadFileToStorage } from '@/server/storage/service';
import { matchesDeclaredTypeAndMagic } from '@/lib/file-validation';

export const dynamic = 'force-dynamic';

const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB
const ALLOWED_MIME_TYPES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/jpg',
]);
const ALLOWED_EXTENSIONS = new Set(['.pdf', '.jpg', '.jpeg', '.png', '.webp']);

async function handleNotaDinasPost(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    // 1. Authenticate user
    let user;
    try {
      user = await getSessionUser();
    } catch (authErr: unknown) {
      const authMessage = authErr instanceof Error ? authErr.message : 'Authentication required';
      console.error('[Upload Nota Dinas Error]: Authentication required', authErr);
      return NextResponse.json(
        {
          success: false,
          message: 'Sesi login telah berakhir. Silakan login kembali.',
          error: { code: 'UNAUTHORIZED', message: authMessage },
        },
        { status: 401 }
      );
    }

    // 2. Validate booking ID
    const resolvedParams = context?.params ? await Promise.resolve(context.params) : null;
    const id = resolvedParams?.id;
    if (!id || typeof id !== 'string') {
      console.error('[Upload Nota Dinas Error]: Missing booking id');
      return NextResponse.json(
        {
          success: false,
          message: 'Booking ID tidak valid atau hilang',
          error: { code: 'INVALID_ID', message: 'Missing booking id' },
        },
        { status: 400 }
      );
    }

    // 3. Find booking in database
    const booking = await prisma.booking.findUnique({
      where: { id },
    });

    if (!booking) {
      console.error(`[Upload Nota Dinas Error]: Booking #${id} not found`);
      return NextResponse.json(
        {
          success: false,
          message: 'Booking tidak ditemukan',
          error: { code: 'NOT_FOUND', message: 'Booking not found' },
        },
        { status: 404 }
      );
    }

    // 4. Authorization check: owner (pemesan) or admin
    const isOwner = booking.userId === user.id;
    const isAdmin = user.role === 'ADMIN';

    if (!isOwner && !isAdmin) {
      console.error(
        `[Upload Nota Dinas Error]: User ${user.id} (${user.role}) is not authorized to upload for booking ${id}`
      );
      return NextResponse.json(
        {
          success: false,
          message: 'Hanya pemesan atau admin yang dapat mengunggah Nota Dinas untuk pesanan ini',
          error: {
            code: 'FORBIDDEN',
            message: 'Hanya pemesan yang dapat mengunggah Nota Dinas',
          },
        },
        { status: 403 }
      );
    }

    if (
      booking.status === BookingStatus.COMPLETED ||
      booking.status === BookingStatus.CANCELLED ||
      booking.status === BookingStatus.REJECTED
    ) {
      return NextResponse.json(
        {
          success: false,
          message: `Nota Dinas tidak dapat diunggah atau diubah saat pesanan berstatus ${booking.status}`,
          error: {
            code: 'INVALID_STATUS',
            message: `Cannot upload Nota Dinas for booking in status ${booking.status}`,
          },
        },
        { status: 409 }
      );
    }

    // 5. Parse multipart form data
    let formData: FormData;
    try {
      formData = await req.formData();
    } catch (formErr) {
      console.error('[Upload Nota Dinas Error]: Could not parse multipart form data', formErr);
      return NextResponse.json(
        {
          success: false,
          message: 'Format data unggahan tidak valid (harus multipart form-data)',
          error: { code: 'INVALID_FORM_DATA', message: 'Could not parse multipart form data' },
        },
        { status: 400 }
      );
    }

    const file = formData.get('file');
    if (!file || typeof file === 'string' || !(file instanceof Blob)) {
      console.error('[Upload Nota Dinas Error]: No valid file uploaded');
      return NextResponse.json(
        {
          success: false,
          message: 'File dokumen Nota Dinas wajib dilampirkan',
          error: { code: 'FILE_REQUIRED', message: 'No file uploaded or invalid file field' },
        },
        { status: 400 }
      );
    }

    // 6. Validate file size (non-empty and <= 10MB)
    if (file.size <= 0 || file.size > MAX_FILE_SIZE) {
      console.error(`[Upload Nota Dinas Error]: Invalid file size (${file.size})`);
      return NextResponse.json(
        {
          success: false,
          message:
            file.size <= 0
              ? 'File dokumen Nota Dinas kosong atau rusak'
              : `Ukuran file (${(file.size / (1024 * 1024)).toFixed(2)} MB) melebihi batas maksimal 10MB`,
          error: {
            code: 'FILE_TOO_LARGE',
            message:
              file.size <= 0
                ? 'Empty file upload is not allowed'
                : 'File size exceeds maximum limit of 10MB',
          },
        },
        { status: 400 }
      );
    }

    // 7. Validate MIME type, extension (strictly BOTH valid when present), and magic bytes
    const originalName = file instanceof File ? file.name : 'nota-dinas.pdf';
    const extFromName = path.extname(originalName).toLowerCase();
    const isValidMime = !file.type || ALLOWED_MIME_TYPES.has(file.type.toLowerCase());
    const isValidExt = !extFromName || ALLOWED_EXTENSIONS.has(extFromName);
    const hasMimeOrExt = Boolean(file.type || extFromName);

    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    const detectedKind =
      hasMimeOrExt && isValidMime && isValidExt
        ? matchesDeclaredTypeAndMagic(buffer, file.type || '', extFromName, [
            'pdf',
            'jpeg',
            'png',
            'webp',
          ])
        : null;

    if (!detectedKind) {
      console.error(
        `[Upload Nota Dinas Error]: Invalid file signature/type "${file.type}" or extension "${extFromName}"`
      );
      return NextResponse.json(
        {
          success: false,
          message: 'Hanya dokumen PDF dan gambar format JPEG, PNG, atau WebP yang valid diperbolehkan',
          error: {
            code: 'INVALID_FILE_TYPE',
            message: 'Only valid PDF documents and JPEG, PNG, WebP images are allowed',
          },
        },
        { status: 400 }
      );
    }

    const safeExt =
      detectedKind === 'pdf'
        ? '.pdf'
        : detectedKind === 'png'
        ? '.png'
        : detectedKind === 'webp'
        ? '.webp'
        : '.jpg';

    const effectiveMimeType =
      safeExt === '.pdf'
        ? 'application/pdf'
        : safeExt === '.png'
        ? 'image/png'
        : safeExt === '.webp'
        ? 'image/webp'
        : 'image/jpeg';

    const cleanBookingNum = (booking.bookingNumber || 'BK').replace(/[^a-zA-Z0-9_-]/g, '');
    const randomSuffix = crypto.randomBytes(6).toString('hex');
    const filename = `nota-${cleanBookingNum}-${Date.now()}-${randomSuffix}${safeExt}`;

    // 8. Upload to Storage (Supabase Storage with local fallback)
    const uploadResult = await uploadFileToStorage({
      bucket: 'nota-dinas',
      folder: cleanBookingNum,
      filename,
      buffer,
      contentType: effectiveMimeType,
      originalName,
    });

    if (!uploadResult.success || !uploadResult.storagePath) {
      console.error('[Upload Nota Dinas Error]: Storage upload failed:', uploadResult.error);
      return NextResponse.json(
        {
          success: false,
          message:
            uploadResult.error ||
            'Gagal menyimpan file ke penyimpanan. Silakan periksa konfigurasi Supabase Storage.',
          error: {
            code: 'STORAGE_UPLOAD_FAILED',
            message: uploadResult.error || 'Storage upload failed',
          },
        },
        { status: 400 }
      );
    }

    const storedRef = uploadResult.storagePath || uploadResult.publicUrl;

    // 9. Update Database Record atomically (and sync Nota Dinas across active units in the same group)
    const bookingGroupId = (booking as { bookingGroupId?: string | null }).bookingGroupId;
    const applyNotaUpdate = async (
      dbClient: Pick<typeof prisma, 'booking' | '$queryRawUnsafe'>
    ) => {
      if (typeof dbClient.$queryRawUnsafe === 'function') {
        const lockedRows = await Promise.resolve(
          dbClient.$queryRawUnsafe<Array<{ id: string; status: BookingStatus }>>(
            'SELECT id, status FROM bookings WHERE id = $1 FOR UPDATE',
            id
          )
        ).catch(() => null);
        const lockedRow = Array.isArray(lockedRows) ? lockedRows[0] : undefined;
        if (lockedRow) {
          const currentStatus = lockedRow.status;
          if (
            currentStatus === BookingStatus.COMPLETED ||
            currentStatus === BookingStatus.CANCELLED ||
            currentStatus === BookingStatus.REJECTED
          ) {
            return { conflictStatus: currentStatus, missing: false };
          }
        }
      }

      const row = await dbClient.booking.update({
        where: { id },
        data: {
          notaDinasUrl: storedRef,
          notaDinasFilename: originalName,
          rejectedReason: null,
        },
        include: {
          user: { select: { id: true, name: true, email: true, phone: true } },
          driver: { include: { user: { select: { id: true, name: true, phone: true } } } },
          vehicle: true,
          operationalLocation: true,
        },
      });

      let siblingsUpdated = 0;
      if (bookingGroupId && typeof dbClient.booking.updateMany === 'function') {
        const syncResult = await dbClient.booking.updateMany({
          where: {
            bookingGroupId,
            id: { not: id },
            status: {
              notIn: [
                BookingStatus.COMPLETED,
                BookingStatus.CANCELLED,
                BookingStatus.REJECTED,
              ],
            },
          },
          data: {
            notaDinasUrl: storedRef,
            notaDinasFilename: originalName,
            rejectedReason: null,
          },
        });
        siblingsUpdated = syncResult.count;
      }

      return { conflictStatus: null, missing: false, row, siblingsUpdated };
    };

    const txOutcome =
      typeof prisma.$transaction === 'function'
        ? await prisma.$transaction((tx) => applyNotaUpdate(tx))
        : await applyNotaUpdate(prisma);

    if (txOutcome.missing) {
      return NextResponse.json(
        {
          success: false,
          message: 'Booking tidak ditemukan',
          error: { code: 'NOT_FOUND', message: 'Booking not found' },
        },
        { status: 404 }
      );
    }

    if (txOutcome.conflictStatus) {
      return NextResponse.json(
        {
          success: false,
          message: `Nota Dinas tidak dapat diubah saat pesanan berstatus ${txOutcome.conflictStatus}`,
          error: {
            code: 'INVALID_STATUS',
            message: `Cannot update Nota Dinas in status ${txOutcome.conflictStatus}`,
          },
        },
        { status: 409 }
      );
    }

    const updated = txOutcome.row!;
    const syncedSiblingCount = txOutcome.siblingsUpdated ?? 0;

    // 10. Background operations (non-blocking)
    try {
      const ctx = getClientContext(req, user.id);
      await logAuditEvent({
        actorUserId: user.id,
        action: 'booking.nota_dinas_uploaded',
        entityType: 'Booking',
        entityId: id,
        newValue: {
          notaDinasUrl: storedRef,
          notaDinasFilename: originalName,
          fileSize: file.size,
          storageProvider: uploadResult.storageProvider,
        },
        ip: ctx.ip,
        userAgent: ctx.userAgent,
      });
    } catch (auditErr) {
      console.error('[Upload Nota Dinas Error]: Audit log failed:', auditErr);
    }

    try {
      await notifyAdmins({
        type: 'BOOKING_NOTA_DINAS_UPLOADED',
        title: 'Nota Dinas Diunggah',
        body: `Nota dinas untuk booking ${updated.bookingNumber} telah diunggah (${originalName}). Silakan verifikasi dan berikan approval.`,
        data: { bookingId: updated.id },
      });
    } catch (notifErr) {
      console.error('[Upload Nota Dinas Error]: Admin notification failed:', notifErr);
    }

    try {
      await publishEvent({
        type: 'booking:update',
        data: { bookingId: updated.id, status: updated.status, userId: updated.userId },
      });
    } catch (realtimeErr) {
      console.error('[Upload Nota Dinas Error]: Realtime event failed:', realtimeErr);
    }

    // 11. Return clean structured JSON
    return NextResponse.json({
      success: true,
      url: storedRef,
      data: updated,
      syncedSiblingCount,
    });
  } catch (error: unknown) {
    console.error('[Upload Nota Dinas Error]:', error);
    return NextResponse.json(
      {
        success: false,
        message: 'Terjadi kesalahan internal server saat memproses Nota Dinas',
        error: {
          code: 'INTERNAL_ERROR',
          message: 'Internal server error',
        },
      },
      { status: 500 }
    );
  }
}

export const POST = withRateLimit(handleNotaDinasPost, RATE_LIMIT_CONFIG.UPLOAD);
