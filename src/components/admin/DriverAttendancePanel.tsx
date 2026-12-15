'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Icon } from '@/components/ui/Icon';
import { Spinner } from '@/components/ui/Spinner';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { StatusBadge } from '@/components/ui/StatusBadge';
import { useTranslation } from '@/components/providers/LanguageProvider';
import { translateStatus } from '@/lib/i18n';
import { formatWibDateKey, addDaysWibKey } from '@/lib/jakarta-time';

type AttendanceStatusCode = 'PRESENT' | 'LEAVE' | 'SICK' | 'PERMISSION' | 'ABSENT';

interface DailyAttendanceRow {
  driverId: string;
  driverName: string;
  email: string;
  phone: string;
  licenseNumber: string;
  date: string;
  status: AttendanceStatusCode | null;
  notes: string;
  recordedByName: string | null;
  updatedAt: string | null;
}

interface HistoryAttendanceRow {
  id: string;
  driverId: string;
  driverName: string;
  email: string;
  phone: string;
  date: string;
  dayName: string;
  status: AttendanceStatusCode;
  notes: string;
  recordedByName: string;
  updatedAt: string;
}

interface AttendanceResponse {
  selectedDate: string;
  range: {
    startDate: string;
    endDate: string;
    preset: string;
  };
  summary: {
    present: number;
    leave: number;
    sick: number;
    permission: number;
    absent: number;
    totalRecords: number;
  };
  dailyRows: DailyAttendanceRow[];
  historyRows: HistoryAttendanceRow[];
}

const ATTENDANCE_STATUSES: AttendanceStatusCode[] = [
  'PRESENT',
  'LEAVE',
  'SICK',
  'PERMISSION',
  'ABSENT',
];

function getStatusPillStyle(status: AttendanceStatusCode, active: boolean): string {
  if (!active) {
    return 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50';
  }
  switch (status) {
    case 'PRESENT':
      return 'border-success-600 bg-success-600 text-white';
    case 'LEAVE':
      return 'border-warning-600 bg-warning-600 text-white';
    case 'SICK':
      return 'border-amber-600 bg-amber-600 text-white';
    case 'PERMISSION':
      return 'border-sky-600 bg-sky-600 text-white';
    case 'ABSENT':
      return 'border-[#991B1B] bg-[#991B1B] text-white';
  }
}

export function DriverAttendancePanel() {
  const { locale, t, format } = useTranslation();
  const a = t.adminPages.drivers.attendance;

  const todayWib = useMemo(() => formatWibDateKey(new Date()), []);
  const [selectedDate, setSelectedDate] = useState(todayWib);
  const [preset, setPreset] = useState<'today' | '7d' | 'month' | 'custom'>('month');
  const [customStart, setCustomStart] = useState(() => addDaysWibKey(todayWib, -6));
  const [customEnd, setCustomEnd] = useState(todayWib);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [data, setData] = useState<AttendanceResponse | null>(null);
  const [notesDraft, setNotesDraft] = useState<Record<string, string>>({});
  const [isLoading, setIsLoading] = useState(true);
  const [savingDriverId, setSavingDriverId] = useState<string | null>(null);
  const [isBulkSaving, setIsBulkSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const buildQueryParams = useCallback(() => {
    const params = new URLSearchParams({
      date: selectedDate,
      preset,
    });
    if (preset === 'custom') {
      params.set('startDate', customStart);
      params.set('endDate', customEnd);
    }
    if (search.trim()) params.set('search', search.trim());
    if (statusFilter) params.set('status', statusFilter);
    return params;
  }, [selectedDate, preset, customStart, customEnd, search, statusFilter]);

  const fetchAttendance = useCallback(
    async (silent = false) => {
      if (!silent) setIsLoading(true);
      setError(null);
      try {
        const res = await fetch(`/api/admin/drivers/attendance?${buildQueryParams().toString()}`, {
          cache: 'no-store',
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          setError(err.error?.message || t.common.genericError);
          return;
        }
        const json = await res.json();
        const payload: AttendanceResponse = json.data;
        setData(payload);
        setNotesDraft((prev) => {
          const next = { ...prev };
          for (const row of payload.dailyRows) {
            if (next[row.driverId] === undefined) {
              next[row.driverId] = row.notes || '';
            }
          }
          return next;
        });
      } catch {
        setError(t.common.networkError);
      } finally {
        if (!silent) setIsLoading(false);
      }
    },
    [buildQueryParams, t.common.genericError, t.common.networkError]
  );

  useEffect(() => {
    const timer = setTimeout(() => {
      void fetchAttendance(false);
    }, 0);
    return () => clearTimeout(timer);
  }, [fetchAttendance]);

  const handleSaveRow = async (
    row: DailyAttendanceRow,
    nextStatus: AttendanceStatusCode,
    overrideNotes?: string
  ) => {
    setSavingDriverId(row.driverId);
    setError(null);
    setNotice(null);
    const notes = overrideNotes !== undefined ? overrideNotes : (notesDraft[row.driverId] ?? row.notes ?? '');
    try {
      const res = await fetch('/api/admin/drivers/attendance', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          driverId: row.driverId,
          date: selectedDate,
          status: nextStatus,
          notes,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(json.error?.message || t.common.genericError);
        return;
      }
      setNotice(
        format(a.savedNotice, {
          name: row.driverName,
          status: translateStatus(locale, nextStatus),
        })
      );
      await fetchAttendance(true);
    } catch {
      setError(t.common.networkError);
    } finally {
      setSavingDriverId(null);
    }
  };

  const handleMarkAllPresent = async () => {
    setIsBulkSaving(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch('/api/admin/drivers/attendance/bulk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          date: selectedDate,
          driverIds: data?.dailyRows.map((r) => r.driverId),
          overwrite: false,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(json.error?.message || t.common.genericError);
        return;
      }
      const result = json.data as { updatedCount: number; skippedCount: number };
      setNotice(
        format(a.markAllSuccess, {
          count: result.updatedCount,
          skipped: result.skippedCount,
        })
      );
      await fetchAttendance(true);
    } catch {
      setError(t.common.networkError);
    } finally {
      setIsBulkSaving(false);
    }
  };

  const excelDownloadUrl = `/api/admin/drivers/attendance/excel?${buildQueryParams().toString()}`;

  return (
    <div className="space-y-5">
      {/* 4 Summary KPI Cards */}
      <div className="grid grid-cols-1 gap-3 min-[360px]:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
            {a.kpiPresent}
          </p>
          <p className="mt-1 font-mono text-2xl font-bold text-success-600 tabular-nums">
            {data?.summary.present ?? 0}
          </p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
            {a.kpiLeave}
          </p>
          <p className="mt-1 font-mono text-2xl font-bold text-warning-600 tabular-nums">
            {data?.summary.leave ?? 0}
          </p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
            {a.kpiSickPermission}
          </p>
          <p className="mt-1 font-mono text-2xl font-bold text-sky-600 tabular-nums">
            {(data?.summary.sick ?? 0) + (data?.summary.permission ?? 0)}
          </p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
            {a.kpiAbsent}
          </p>
          <p className="mt-1 font-mono text-2xl font-bold text-[#991B1B] tabular-nums">
            {data?.summary.absent ?? 0}
          </p>
        </div>
      </div>

      {/* Filters & Quick Actions */}
      <div className="space-y-3 rounded-xl border border-slate-200 bg-white p-4">
        <div className="flex flex-col justify-between gap-3 xl:flex-row xl:items-center">
          <div className="flex flex-wrap items-center gap-2.5 sm:gap-3">
            <label className="flex w-full min-w-0 items-center gap-2 text-xs font-semibold text-slate-700 sm:w-auto">
              <span className="shrink-0 text-[10px] uppercase tracking-wider text-slate-500">
                {a.dateLabel}
              </span>
              <input
                type="date"
                value={selectedDate}
                onChange={(e) => {
                  setNotesDraft({});
                  setSelectedDate(e.target.value);
                }}
                className="min-h-9 h-9 w-full min-w-0 rounded-lg border border-slate-300 bg-white px-2.5 !py-1 font-mono text-xs text-slate-900 sm:w-auto"
              />
            </label>

            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                {a.periodLabel}
              </span>
              {(
                [
                  { id: 'today', label: a.presetToday },
                  { id: '7d', label: a.preset7d },
                  { id: 'month', label: a.presetMonth },
                  { id: 'custom', label: a.presetCustom },
                ] as const
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  data-compact-btn="true"
                  onClick={() => setPreset(item.id)}
                  className={`h-9 cursor-pointer rounded-lg px-2.5 text-xs font-semibold transition-colors ${
                    preset === item.id
                      ? 'bg-slate-900 text-white'
                      : 'border border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>

            {preset === 'custom' && (
              <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
                <input
                  type="date"
                  aria-label={a.startDateLabel}
                  value={customStart}
                  max={customEnd}
                  onChange={(e) => setCustomStart(e.target.value)}
                  className="min-h-9 h-9 min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-2.5 !py-1 font-mono text-xs text-slate-900 sm:flex-initial"
                />
                <span className="text-xs text-slate-400">→</span>
                <input
                  type="date"
                  aria-label={a.endDateLabel}
                  value={customEnd}
                  min={customStart}
                  onChange={(e) => setCustomEnd(e.target.value)}
                  className="min-h-9 h-9 min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-2.5 !py-1 font-mono text-xs text-slate-900 sm:flex-initial"
                />
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={isBulkSaving || isLoading || !data?.dailyRows.length}
              onClick={handleMarkAllPresent}
              className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-lg bg-[#991B1B] px-3.5 text-xs font-semibold text-white transition-colors hover:bg-brand-700 disabled:opacity-50"
            >
              {isBulkSaving ? <Spinner size="sm" className="text-white" /> : <Icon name="checkCheck" className="size-4" />}
              <span>{isBulkSaving ? a.markingAllBtn : a.markAllPresentBtn}</span>
            </button>

            <a
              href={excelDownloadUrl}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50"
            >
              <Icon name="download" className="size-4 text-[#991B1B]" />
              <span>{a.exportExcelBtn}</span>
            </a>
          </div>
        </div>

        <div className="flex flex-col gap-3 border-t border-slate-100 pt-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="relative w-full sm:w-80">
            <span className="pointer-events-none absolute inset-y-0 left-3 flex items-center">
              <Icon name="search" className="size-4 text-slate-400" />
            </span>
            <input
              type="text"
              placeholder={a.searchDriverPlaceholder}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="min-h-9 h-9 w-full min-w-0 rounded-lg border border-slate-300 bg-white pl-9 pr-3 !py-1 text-xs font-medium text-slate-900"
            />
          </div>

          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="min-h-9 h-9 w-full min-w-0 cursor-pointer rounded-lg border border-slate-300 bg-white px-3 !py-1 text-xs font-medium text-slate-800 sm:w-auto"
          >
            <option value="">{a.allStatusOption}</option>
            {ATTENDANCE_STATUSES.map((st) => (
              <option key={st} value={st}>
                {translateStatus(locale, st)}
              </option>
            ))}
          </select>
        </div>
      </div>

      {error && <ErrorBanner message={error} onDismiss={() => setError(null)} />}

      {notice && (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-success-200 bg-success-50 px-4 py-3 text-xs font-medium text-success-700">
          <div className="flex min-w-0 items-center gap-2">
            <Icon name="check" className="size-4 shrink-0 text-success-600" />
            <span className="min-w-0 break-words">{notice}</span>
          </div>
          <button
            type="button"
            data-compact-btn="true"
            onClick={() => setNotice(null)}
            className="shrink-0 cursor-pointer rounded px-2 py-1 text-xs font-semibold text-success-700 hover:bg-success-100"
          >
            {t.common.close}
          </button>
        </div>
      )}

      {/* Daily Quick-Input Table (Desktop) + Mobile Cards */}
      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
        {isLoading && !data ? (
          <div className="flex items-center justify-center gap-2.5 py-14 text-xs font-medium text-slate-500">
            <Spinner size="md" />
            <span>{t.common.loading}</span>
          </div>
        ) : !data?.dailyRows.length ? (
          <div className="py-12 text-center text-xs text-slate-500">{a.emptyDaily}</div>
        ) : (
          <>
            {/* Desktop table */}
            <div className="hidden overflow-x-auto lg:block">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                  <tr>
                    <th className="px-4 py-3">{a.colDriver}</th>
                    <th className="px-4 py-3">{a.colStatusInput}</th>
                    <th className="px-4 py-3">{a.colNotes}</th>
                    <th className="px-4 py-3">{a.colRecordedBy}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {data.dailyRows.map((row) => {
                    const isSaving = savingDriverId === row.driverId;
                    const draft = notesDraft[row.driverId] ?? row.notes ?? '';
                    return (
                      <tr key={row.driverId} className="hover:bg-slate-50/70">
                        <td className="px-4 py-3">
                          <div className="font-semibold text-slate-900">{row.driverName}</div>
                          <div className="font-mono text-[11px] text-slate-500">
                            {row.licenseNumber} · {row.phone}
                          </div>
                        </td>
                        <td className="px-4 py-3">
                          <div className="flex flex-wrap items-center gap-1.5">
                            {ATTENDANCE_STATUSES.map((st) => (
                              <button
                                key={st}
                                type="button"
                                disabled={isSaving}
                                onClick={() => void handleSaveRow(row, st)}
                                className={`min-h-8 cursor-pointer rounded-md border px-2.5 text-[11px] font-semibold transition-colors disabled:opacity-50 ${getStatusPillStyle(
                                  st,
                                  row.status === st
                                )}`}
                              >
                                {translateStatus(locale, st)}
                              </button>
                            ))}
                            {!row.status && (
                              <span className="ml-1 rounded border border-dashed border-slate-300 px-2 py-0.5 text-[10px] font-medium text-slate-400">
                                {a.unmarkedTag}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-1.5">
                            <input
                              type="text"
                              value={draft}
                              onChange={(e) =>
                                setNotesDraft((prev) => ({ ...prev, [row.driverId]: e.target.value }))
                              }
                              placeholder={a.notesPlaceholder}
                              className="min-h-8 w-full min-w-[200px] rounded-lg border border-slate-300 bg-white px-2.5 text-xs text-slate-800"
                            />
                            <button
                              type="button"
                              disabled={isSaving}
                              onClick={() =>
                                void handleSaveRow(row, row.status ?? 'PRESENT', draft)
                              }
                              className="min-h-8 shrink-0 cursor-pointer rounded-lg border border-slate-200 bg-white px-2.5 text-[11px] font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                            >
                              {isSaving ? <Spinner size="sm" /> : a.saveNotesBtn}
                            </button>
                          </div>
                        </td>
                        <td className="px-4 py-3 text-[11px] text-slate-500">
                          {row.recordedByName || '—'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Mobile cards */}
            <div className="divide-y divide-slate-100 lg:hidden">
              {data.dailyRows.map((row) => {
                const isSaving = savingDriverId === row.driverId;
                const draft = notesDraft[row.driverId] ?? row.notes ?? '';
                return (
                  <div key={row.driverId} className="space-y-3 p-4">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="truncate text-sm font-semibold text-slate-900">{row.driverName}</p>
                        <p className="truncate font-mono text-[11px] text-slate-500">
                          {row.licenseNumber} · {row.phone}
                        </p>
                      </div>
                      {row.status ? (
                        <StatusBadge status={row.status} />
                      ) : (
                        <span className="shrink-0 rounded border border-dashed border-slate-300 px-2 py-0.5 text-[10px] font-medium text-slate-400">
                          {a.unmarkedTag}
                        </span>
                      )}
                    </div>

                    <div className="flex flex-wrap gap-1.5">
                      {ATTENDANCE_STATUSES.map((st) => (
                        <button
                          key={st}
                          type="button"
                          disabled={isSaving}
                          onClick={() => void handleSaveRow(row, st)}
                          className={`min-h-9 cursor-pointer rounded-md border px-2.5 text-xs font-semibold transition-colors disabled:opacity-50 ${getStatusPillStyle(
                            st,
                            row.status === st
                          )}`}
                        >
                          {translateStatus(locale, st)}
                        </button>
                      ))}
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        type="text"
                        value={draft}
                        onChange={(e) =>
                          setNotesDraft((prev) => ({ ...prev, [row.driverId]: e.target.value }))
                        }
                        placeholder={a.notesPlaceholder}
                        className="min-h-9 h-9 min-w-[10rem] flex-1 rounded-lg border border-slate-300 bg-white px-2.5 !py-1 text-xs text-slate-800"
                      />
                      <button
                        type="button"
                        disabled={isSaving}
                        onClick={() => void handleSaveRow(row, row.status ?? 'PRESENT', draft)}
                        className="h-9 shrink-0 cursor-pointer rounded-lg border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                      >
                        {a.saveNotesBtn}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </div>

      {/* Period Log History */}
      <section className="overflow-hidden rounded-xl border border-slate-200 bg-white">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-3">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-700">
            {a.historyHeading}
          </h3>
          {data && (
            <span className="font-mono text-[11px] font-medium text-slate-500 tabular-nums">
              {data.range.startDate} → {data.range.endDate} ({data.historyRows.length})
            </span>
          )}
        </div>
        {!data?.historyRows.length ? (
          <div className="py-10 text-center text-xs text-slate-500">{a.emptyHistory}</div>
        ) : (
          <>
            {/* Mobile card fallback for Period Log History */}
            <div className="divide-y divide-slate-100 lg:hidden">
              {data.historyRows.slice(0, 50).map((log) => (
                <div key={log.id} className="space-y-2 p-4">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-semibold text-slate-900">{log.driverName}</p>
                      <p className="font-mono text-xs text-slate-500 tabular-nums">
                        {log.date} · {log.dayName}
                      </p>
                    </div>
                    <StatusBadge status={log.status} />
                  </div>
                  {log.notes ? (
                    <p className="text-xs text-slate-600">{log.notes}</p>
                  ) : null}
                  <p className="text-[11px] text-slate-500">
                    {a.colRecordedBy}: {log.recordedByName}
                  </p>
                </div>
              ))}
            </div>

            <div className="hidden overflow-x-auto lg:block">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                  <tr>
                    <th className="px-4 py-2.5">{a.colDate}</th>
                    <th className="px-4 py-2.5">{a.colDay}</th>
                    <th className="px-4 py-2.5">{a.colDriver}</th>
                    <th className="px-4 py-2.5">{a.colStatusInput}</th>
                    <th className="px-4 py-2.5">{a.colNotes}</th>
                    <th className="px-4 py-2.5">{a.colRecordedBy}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {data.historyRows.slice(0, 50).map((log) => (
                    <tr key={log.id} className="hover:bg-slate-50/70">
                      <td className="px-4 py-2.5 font-mono text-slate-700 tabular-nums">{log.date}</td>
                      <td className="px-4 py-2.5 text-slate-600">{log.dayName}</td>
                      <td className="px-4 py-2.5 font-semibold text-slate-900">{log.driverName}</td>
                      <td className="px-4 py-2.5">
                        <StatusBadge status={log.status} />
                      </td>
                      <td className="px-4 py-2.5 text-slate-600">{log.notes || '—'}</td>
                      <td className="px-4 py-2.5 text-slate-500">{log.recordedByName}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
