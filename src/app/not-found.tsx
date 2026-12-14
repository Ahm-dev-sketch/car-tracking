import Link from 'next/link';

export default function NotFound() {
  return (
    <div className="min-h-[70vh] flex items-center justify-center px-4 py-12 bg-slate-50 dark:bg-slate-950">
      <div className="w-full max-w-md rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 sm:p-8 shadow-sm text-center">
        <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-xl bg-slate-100 dark:bg-slate-800 text-[#991B1B] dark:text-red-400">
          <svg className="h-6 w-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="10" />
            <polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76" />
          </svg>
        </div>
        <p className="font-mono text-xs font-semibold uppercase tracking-widest text-slate-500 dark:text-slate-400 mb-1">
          404 · Not Found
        </p>
        <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100 mb-2">
          Halaman Tidak Ditemukan
        </h1>
        <p className="text-sm text-slate-600 dark:text-slate-400 leading-relaxed mb-6">
          Alamat yang Anda buka tidak tersedia atau tautan telah berubah.
        </p>
        <Link
          href="/"
          prefetch={false}
          className="inline-flex items-center justify-center gap-2 rounded-lg bg-[#991B1B] hover:bg-[#7F1D1D] text-white px-5 py-2.5 text-sm font-semibold transition-colors"
        >
          Kembali ke Beranda
        </Link>
      </div>
    </div>
  );
}
