import { NextRequest, NextResponse } from 'next/server';
import path from 'path';
import crypto from 'crypto';
import { withErrorHandling, ApiError } from '@/lib/errors';
import { getSessionUser, requireRole } from '@/lib/auth-guard';
import { withRateLimit, RATE_LIMIT_CONFIG } from '@/lib/rate-limit';
import { matchesDeclaredTypeAndMagic } from '@/lib/file-validation';
import { uploadFileToStorage } from '@/server/storage/service';

export const dynamic = 'force-dynamic';

const MAX_FILE_SIZE = 5 * 1024 * 1024; // 5MB
const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/jpg']);
const ALLOWED_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp']);

export const POST = withRateLimit(
  withErrorHandling(async (req: NextRequest) => {
    const user = await getSessionUser();
    requireRole(user, 'ADMIN');

    let formData: FormData;
    try {
      formData = await req.formData();
    } catch {
      throw new ApiError(400, 'INVALID_FORM_DATA', 'Could not parse multipart form data');
    }

    const file = formData.get('file');
    if (!file || !(file instanceof File)) {
      throw new ApiError(400, 'FILE_REQUIRED', 'No file uploaded or invalid file field');
    }

    if (file.size <= 0 || file.size > MAX_FILE_SIZE) {
      throw new ApiError(400, 'FILE_TOO_LARGE', 'File size is empty or exceeds maximum limit of 5MB');
    }

    const extFromName = path.extname(file.name).toLowerCase();
    const isValidMime = ALLOWED_MIME_TYPES.has(file.type.toLowerCase());
    const isValidExt = !extFromName || ALLOWED_EXTENSIONS.has(extFromName);
    const buffer = Buffer.from(await file.arrayBuffer());
    const detectedKind =
      isValidMime && isValidExt
        ? matchesDeclaredTypeAndMagic(buffer, file.type, extFromName, ['jpeg', 'png', 'webp'])
        : null;

    if (!detectedKind) {
      throw new ApiError(
        400,
        'INVALID_FILE_TYPE',
        'Only valid JPEG, PNG, and WebP images are allowed'
      );
    }

    const safeExt =
      detectedKind === 'png' ? '.png' : detectedKind === 'webp' ? '.webp' : '.jpg';
    const effectiveMimeType =
      detectedKind === 'png'
        ? 'image/png'
        : detectedKind === 'webp'
          ? 'image/webp'
          : 'image/jpeg';

    const randomSuffix = crypto.randomBytes(8).toString('hex');
    const filename = `vehicle-${Date.now()}-${randomSuffix}${safeExt}`;

    const uploadResult = await uploadFileToStorage({
      bucket: 'vehicles',
      filename,
      buffer,
      contentType: effectiveMimeType,
      originalName: file.name || filename,
    });

    if (!uploadResult.success) {
      throw new ApiError(
        503,
        'STORAGE_UPLOAD_FAILED',
        uploadResult.error || 'Failed to store uploaded vehicle image'
      );
    }

    const url =
      uploadResult.storageProvider === 'local'
        ? uploadResult.publicUrl || `/uploads/vehicles/${uploadResult.filename}`
        : `/api/upload/vehicles/${encodeURIComponent(uploadResult.storagePath)}`;

    return NextResponse.json(
      {
        data: {
          url,
          filename: uploadResult.filename,
          storagePath: uploadResult.storagePath,
          storageProvider: uploadResult.storageProvider,
          size: file.size,
          type: effectiveMimeType,
        },
      },
      { status: 201 }
    );
  }),
  RATE_LIMIT_CONFIG.ADMIN_MUTATION
);
