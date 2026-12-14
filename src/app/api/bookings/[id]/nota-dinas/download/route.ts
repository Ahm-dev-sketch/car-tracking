import { NextRequest, NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-guard';
import { prisma } from '@/lib/prisma';
import { getSignedStorageUrl, readLocalPrivateFile } from '@/server/storage/service';

export const dynamic = 'force-dynamic';

export async function GET(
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
      console.error('[Download Nota Dinas Error]: Authentication required', authErr);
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
      console.error('[Download Nota Dinas Error]: Missing booking id');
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
      console.error(`[Download Nota Dinas Error]: Booking #${id} not found`);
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
        `[Download Nota Dinas Error]: User ${user.id} (${user.role}) is not authorized to download for booking ${id}`
      );
      return NextResponse.json(
        {
          success: false,
          message: 'Hanya pemesan atau admin yang dapat mengunduh Nota Dinas untuk pesanan ini',
          error: { code: 'FORBIDDEN', message: 'Not authorized to download Nota Dinas' },
        },
        { status: 403 }
      );
    }

    // 5. No document uploaded
    if (!booking.notaDinasUrl) {
      return NextResponse.json(
        {
          success: false,
          message: 'Dokumen Nota Dinas belum diunggah',
          error: { code: 'NOT_FOUND', message: 'Nota Dinas not uploaded' },
        },
        { status: 404 }
      );
    }

    // 6. Local private filesystem fallback: stream securely after auth check instead of public redirect
    if (booking.notaDinasUrl.startsWith('/uploads/')) {
      const local = await readLocalPrivateFile('nota-dinas', booking.notaDinasUrl);
      if (!local) {
        return NextResponse.json(
          {
            success: false,
            message: 'Berkas Nota Dinas tidak ditemukan',
            error: { code: 'NOT_FOUND', message: 'Local file not found' },
          },
          { status: 404 }
        );
      }
      const contentType =
        local.ext === '.pdf'
          ? 'application/pdf'
          : local.ext === '.png'
          ? 'image/png'
          : local.ext === '.webp'
          ? 'image/webp'
          : 'image/jpeg';
      return new NextResponse(new Uint8Array(local.buffer), {
        status: 200,
        headers: {
          'Content-Type': contentType,
          'Content-Disposition': `inline; filename="nota-dinas${local.ext || '.pdf'}"`,
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }

    // 7. Supabase object key: sign a short-lived URL
    const signedUrl = await getSignedStorageUrl('nota-dinas', booking.notaDinasUrl, 60);
    if (!signedUrl) {
      return NextResponse.json(
        {
          success: false,
          message: 'Gagal membuat tautan unduhan. Silakan coba lagi.',
          error: { code: 'SIGNED_URL_FAILED', message: 'Failed to generate signed URL' },
        },
        { status: 500 }
      );
    }

    return NextResponse.redirect(signedUrl);
  } catch (error: unknown) {
    console.error('[Download Nota Dinas Error]:', error);
    return NextResponse.json(
      {
        success: false,
        message: 'Terjadi kesalahan internal server saat mengunduh Nota Dinas',
        error: {
          code: 'INTERNAL_ERROR',
          message: 'Internal server error',
        },
      },
      { status: 500 }
    );
  }
}
