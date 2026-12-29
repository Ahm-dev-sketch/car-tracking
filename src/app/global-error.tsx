'use client';

import Link from 'next/link';
import { useEffect } from 'react';

export default function GlobalError({
  error,
  retry,
  reset,
}: {
  error: unknown;
  retry?: () => void;
  reset?: () => void;
}) {
  useEffect(() => {
    console.error('[GlobalErrorBoundary]:', error);
  }, [error]);

  const handleRetry = () => {
    if (typeof retry === 'function') retry();
    else if (typeof reset === 'function') reset();
    else window.location.reload();
  };

  return (
    <html lang="id">
      <body className="min-h-dvh flex items-center justify-center bg-slate-50 text-slate-900 px-4 py-12 font-sans antialiased">
        <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 sm:p-8 shadow-sm text-center">
          <p className="text-[11px] font-semibold uppercase tracking-widest text-[#991B1B] mb-2">
            KCIC Fleet · Recovery Mode
          </p>
          <h1 className="text-xl font-bold text-slate-900 mb-2">
            Aplikasi Perlu Dimuat Ulang
          </h1>
          <p className="text-sm text-slate-600 leading-relaxed mb-6">
            Terjadi kesalahan tak terduga pada sesi aplikasi. Data perjalanan atau pesanan yang sudah tersimpan di server tetap aman.
          </p>
          <div className="flex flex-col sm:flex-row gap-2.5 justify-center">
            <button
              type="button"
              onClick={handleRetry}
              className="rounded-lg bg-[#991B1B] hover:bg-[#7F1D1D] text-white px-5 py-2.5 text-sm font-semibold cursor-pointer"
            >
              Coba Lagi
            </button>
            <Link
              href="/"
              className="rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 px-5 py-2.5 text-sm font-medium no-underline"
            >
              Kembali ke Beranda
            </Link>
          </div>
        </div>
      </body>
    </html>
  );
}
