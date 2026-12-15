import { NextRequest, NextResponse } from 'next/server';
import { readFile } from 'fs/promises';
import path from 'path';
import { withErrorHandling, ApiError } from '@/lib/errors';
import { getSessionUser } from '@/lib/auth-guard';
import { getSignedStorageUrl } from '@/server/storage/service';

export const dynamic = 'force-dynamic';

const ALLOWED_IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp']);

function contentTypeForExt(ext: string): string {
  switch (ext) {
    case '.png':
      return 'image/png';
    case '.webp':
      return 'image/webp';
    default:
      return 'image/jpeg';
  }
}

export const GET = withErrorHandling(
  async (_req: NextRequest, context: { params: Promise<{ filename: string }> }) => {
    await getSessionUser();

    const params = await context.params;
    const rawFilename = params?.filename ?? '';
    const decoded = decodeURIComponent(rawFilename);
    const safeName = path.basename(decoded);
    const ext = path.extname(safeName).toLowerCase();

    if (
      !safeName ||
      safeName !== decoded ||
      decoded.includes('..') ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      !ALLOWED_IMAGE_EXTS.has(ext)
    ) {
      throw new ApiError(400, 'INVALID_FILENAME', 'Invalid vehicle image filename');
    }

    const signedUrl = await getSignedStorageUrl('vehicles', safeName, 300);
    if (signedUrl) {
      const res = NextResponse.redirect(signedUrl, 302);
      res.headers.set('Cache-Control', 'private, max-age=120');
      return res;
    }

    const publicDir = path.resolve(process.cwd(), 'public', 'uploads', 'vehicles');
    const localPath = path.resolve(publicDir, safeName);
    if (!localPath.startsWith(publicDir + path.sep)) {
      throw new ApiError(400, 'INVALID_FILENAME', 'Invalid vehicle image filename');
    }

    try {
      const buffer = await readFile(localPath);
      return new NextResponse(new Uint8Array(buffer), {
        status: 200,
        headers: {
          'Content-Type': contentTypeForExt(ext),
          'Cache-Control': 'private, max-age=300',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    } catch {
      throw new ApiError(404, 'NOT_FOUND', 'Vehicle image not found');
    }
  }
);
