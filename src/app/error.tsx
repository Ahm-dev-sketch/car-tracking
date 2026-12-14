'use client';

import { useEffect } from 'react';
import Link from 'next/link';

export default function AppError({
  error,
  retry,
  reset,
}: {
  error: unknown;
  retry?: () => void;
  reset?: () => void;
}) {
  useEffect(() => {
    console.error('[AppErrorBoundary]:', error);
  }, [error]);

  const digest =
    typeof error === 'object' && error !== null && 'digest' in error
      ? String((error as { digest?: unknown }).digest ?? '')
      : '';

  const handleRetry = () => {
    if (typeof retry === 'function') retry();
    else if (typeof reset === 'function') reset();
    else window.location.reload();
  };

  return (
    <div className="min-h-[70vh] flex items-center justify-center px-4 py-12 bg-slate-50 dark:bg-slate-950">
      <div className="w-full max-w-md rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 sm:p-8 shadow-sm text-center">
        <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-xl bg-red-50 dark:bg-red-950/50 text-[#991B1B] dark:text-red-400">
          <svg className="h-6 w-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
            <path d="M12 9v4" />
            <path d="M12 17h.01" />
          </svg>
        </div>
        <p className="text-[11px] font-semibold uppercase tracking-widest text-[#991B1B] dark:text-red-400 mb-1">
          KCIC Fleet · System Notice
        </p>
        <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100 mb-2">
          Terjadi Gangguan Sementara
        </h1>
        <p className="text-sm text-slate-600 dark:text-slate-400 leading-relaxed mb-6">
          Halaman gagal dimuat atau koneksi sempat terputus. Silakan coba muat ulang atau kembali ke beranda.
        </p>
        {digest ? (
          <p className="mb-5 font-mono text-[11px] text-slate-400 dark:text-slate-500">
            Ref: {digest}
          </p>
        ) : null}
        <div className="flex flex-col sm:flex-row gap-2.5 justify-center">
          <button
            type="button"
            onClick={handleRetry}
            className="inline-flex items-center justify-center gap-2 rounded-lg bg-[#991B1B] hover:bg-[#7F1D1D] text-white px-4 py-2.5 text-sm font-semibold transition-colors cursor-pointer"
          >
            Muat Ulang
          </button>
          <Link
            href="/"
            prefetch={false}
            className="inline-flex items-center justify-center gap-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 px-4 py-2.5 text-sm font-medium transition-colors"
          >
            Beranda
          </Link>
        </div>
      </div>
    </div>
  );
}
