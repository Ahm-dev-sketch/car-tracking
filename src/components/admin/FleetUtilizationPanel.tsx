'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Icon } from '@/components/ui/Icon';
import { Spinner } from '@/components/ui/Spinner';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { useTranslation } from '@/components/providers/LanguageProvider';
import { formatWibDateKey, addDaysWibKey } from '@/lib/jakarta-time';

interface LocationItem {
  id: string;
  name: string;
  code: string;
}

interface HourlyLoadPoint {
  hour: number;
  label: string;
  avgUsedUnits: number;
  peakUsedUnits: number;
  occupancyPct: number;
}

interface HeatmapDayRow {
  weekday: number;
  dayName: string;
  hours: Array<{
    hour: number;
    avgUsedUnits: number;
    occupancyPct: number;
  }>;
}

interface UtilizationResponse {
  range: {
    startDate: string;
    endDate: string;
    preset: string;
    dayCount: number;
  };
  capacity: {
    activeFleet: number;
    totalFleet: number;
  };
  summary: {
    peakWindow: {
      hour: number;
      label: string;
      avgUsedUnits: number;
      occupancyPct: number;
    };
    operationalAvgUtilizationPct: number;
    demandVsCapacity: {
      totalBookings: number;
      fulfilledBookings: number;
      unmetOrCancelledBookings: number;
      activeCapacity: number;
      demandToCapacityRatio: number;
      fulfillmentRatePct: number;
    };
  };
  hourly: HourlyLoadPoint[];
  heatmap: HeatmapDayRow[];
}

function getHeatmapCellClass(occupancyPct: number): string {
  if (occupancyPct <= 0) {
    return 'bg-slate-100 text-slate-400 dark:bg-slate-800/70 dark:text-slate-500';
  }
  if (occupancyPct < 25) {
    return 'bg-rose-100 text-rose-800 dark:bg-rose-950/50 dark:text-rose-200';
  }
  if (occupancyPct < 50) {
    return 'bg-rose-300 text-rose-950 dark:bg-rose-800/60 dark:text-rose-100';
  }
  if (occupancyPct < 80) {
    return 'bg-brand-600 text-white';
  }
  return 'bg-[#991B1B] text-white';
}

export function FleetUtilizationPanel({ locations }: { locations: LocationItem[] }) {
  const { t, format } = useTranslation();
  const u = t.adminPages.vehicles.utilization;

  const todayWib = useMemo(() => formatWibDateKey(new Date()), []);
  const [preset, setPreset] = useState<'7d' | '30d' | 'month' | 'custom'>('7d');
  const [customStart, setCustomStart] = useState(() => addDaysWibKey(todayWib, -6));
  const [customEnd, setCustomEnd] = useState(() => todayWib);
  const [locationId, setLocationId] = useState('');
  const [data, setData] = useState<UtilizationResponse | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [hoveredHour, setHoveredHour] = useState<HourlyLoadPoint | null>(null);
  const [hoveredCell, setHoveredCell] = useState<{
    dayName: string;
    hour: number;
    avgUsedUnits: number;
    occupancyPct: number;
  } | null>(null);

  const fetchUtilization = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({ preset });
      if (preset === 'custom') {
        params.set('startDate', customStart);
        params.set('endDate', customEnd);
      }
      if (locationId) {
        params.set('locationId', locationId);
      }
      const res = await fetch(`/api/admin/vehicles/utilization?${params.toString()}`, {
        cache: 'no-store',
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        setError(err.error?.message || t.common.genericError);
        return;
      }
      const json = await res.json();
      setData(json.data);
    } catch {
      setError(t.common.networkError);
    } finally {
      setIsLoading(false);
    }
  }, [preset, customStart, customEnd, locationId, t.common.genericError, t.common.networkError]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void fetchUtilization();
    }, 0);
    return () => clearTimeout(timer);
  }, [fetchUtilization]);

  // SVG chart scale
  const chartScale = useMemo(() => {
    if (!data) return { maxY: 1, yCap: 1 };
    const maxHourly = Math.max(
      ...data.hourly.map((h) => h.avgUsedUnits),
      data.capacity.activeFleet,
      1
    );
    return {
      maxY: Math.ceil(maxHourly * 1.1),
      yCap: data.capacity.activeFleet,
    };
  }, [data]);

  const svgWidth = 860;
  const svgHeight = 250;
  const padLeft = 40;
  const padRight = 20;
  const padTop = 24;
  const padBottom = 36;
  const plotW = svgWidth - padLeft - padRight;
  const plotH = svgHeight - padTop - padBottom;
  const capY =
    padTop + plotH - (Math.min(chartScale.yCap, chartScale.maxY) / chartScale.maxY) * plotH;

  return (
    <div className="space-y-5">
      {/* Controls bar */}
      <div className="flex flex-col justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4 lg:flex-row lg:items-center">
        <div className="flex flex-wrap items-center gap-2">
          {(
            [
              { id: '7d', label: u.preset7d },
              { id: '30d', label: u.preset30d },
              { id: 'month', label: u.presetMonth },
              { id: 'custom', label: u.presetCustom },
            ] as const
          ).map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setPreset(item.id)}
              className={`min-h-9 cursor-pointer rounded-lg px-3 text-xs font-semibold transition-colors ${
                preset === item.id
                  ? 'bg-[#991B1B] text-white'
                  : 'border border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
              }`}
            >
              {item.label}
            </button>
          ))}

          {preset === 'custom' && (
            <div className="flex flex-wrap items-center gap-2 pl-1">
              <label className="flex items-center gap-1.5 text-[11px] font-medium text-slate-600">
                <span>{u.startDateLabel}</span>
                <input
                  type="date"
                  value={customStart}
                  max={customEnd}
                  onChange={(e) => setCustomStart(e.target.value)}
                  className="min-h-9 rounded-lg border border-slate-300 bg-white px-2.5 font-mono text-xs text-slate-800"
                />
              </label>
              <label className="flex items-center gap-1.5 text-[11px] font-medium text-slate-600">
                <span>{u.endDateLabel}</span>
                <input
                  type="date"
                  value={customEnd}
                  min={customStart}
                  max={todayWib}
                  onChange={(e) => setCustomEnd(e.target.value)}
                  className="min-h-9 rounded-lg border border-slate-300 bg-white px-2.5 font-mono text-xs text-slate-800"
                />
              </label>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
            {u.hubFilterLabel}
          </span>
          <select
            value={locationId}
            onChange={(e) => setLocationId(e.target.value)}
            className="min-h-9 cursor-pointer rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium text-slate-800 focus:border-brand-600 focus:outline-none"
          >
            <option value="">{u.allHubsOption}</option>
            {locations.map((loc) => (
              <option key={loc.id} value={loc.id}>
                {loc.name} ({loc.code})
              </option>
            ))}
          </select>
        </div>
      </div>

      {error && <ErrorBanner message={error} onDismiss={() => setError(null)} />}

      {isLoading && !data ? (
        <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-slate-200 bg-white py-16 text-xs font-medium text-slate-500">
          <Spinner size="md" />
          <span>{u.loading}</span>
        </div>
      ) : data ? (
        <>
          {/* 3 KPI Summary Cards */}
          <div className="grid grid-cols-1 gap-3.5 md:grid-cols-3">
            <div className="rounded-xl border border-slate-200 bg-white p-4">
              <div className="flex items-center justify-between gap-2">
                <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                  {u.kpiPeakTitle}
                </p>
                <Icon name="clock" className="size-4 text-[#991B1B]" />
              </div>
              <p className="mt-2 font-mono text-xl font-bold tracking-tight text-slate-900 tabular-nums">
                {data.summary.peakWindow.label}
              </p>
              <p className="mt-1 text-xs font-medium text-slate-600 tabular-nums">
                {format(u.kpiPeakDesc, {
                  avg: data.summary.peakWindow.avgUsedUnits.toFixed(1),
                  cap: data.capacity.activeFleet,
                  pct: data.summary.peakWindow.occupancyPct.toFixed(1),
                })}
              </p>
            </div>

            <div className="rounded-xl border border-slate-200 bg-white p-4">
              <div className="flex items-center justify-between gap-2">
                <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                  {u.kpiOpUtilTitle}
                </p>
                <Icon name="barChart" className="size-4 text-brand-600" />
              </div>
              <p className="mt-2 font-mono text-2xl font-bold tracking-tight text-slate-900 tabular-nums">
                {data.summary.operationalAvgUtilizationPct.toFixed(1)}%
              </p>
              <p className="mt-1 text-xs font-medium text-slate-600">
                {u.kpiOpUtilDesc}
              </p>
            </div>

            <div className="rounded-xl border border-slate-200 bg-white p-4">
              <div className="flex items-center justify-between gap-2">
                <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                  {u.kpiDemandRatioTitle}
                </p>
                <Icon name="car" className="size-4 text-slate-500" />
              </div>
              <p className="mt-2 font-mono text-2xl font-bold tracking-tight text-slate-900 tabular-nums">
                {data.summary.demandVsCapacity.demandToCapacityRatio.toFixed(2)}x
                <span className="ml-2 text-xs font-semibold text-slate-500">
                  ({data.summary.demandVsCapacity.totalBookings} / {data.summary.demandVsCapacity.activeCapacity})
                </span>
              </p>
              <p className="mt-1 text-xs font-medium text-slate-600 tabular-nums">
                {format(u.kpiDemandRatioDesc, {
                  fulfilled: data.summary.demandVsCapacity.fulfilledBookings,
                  unmet: data.summary.demandVsCapacity.unmetOrCancelledBookings,
                  total: data.summary.demandVsCapacity.totalBookings,
                })}
              </p>
            </div>
          </div>

          {/* Hourly Fleet Load Chart (00:00 - 23:00 WIB) */}
          <section className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5">
            <div className="flex flex-col justify-between gap-2 sm:flex-row sm:items-center">
              <div>
                <h2 className="text-sm font-semibold tracking-tight text-slate-900">
                  {u.hourlyChartTitle}
                </h2>
                <p className="mt-0.5 text-xs text-slate-500">
                  {format(u.hourlyChartSub, { cap: data.capacity.activeFleet })}
                </p>
              </div>
              <div className="min-h-6 text-right font-mono text-xs font-semibold text-slate-700 tabular-nums">
                {hoveredHour ? (
                  <span className="inline-flex items-center gap-2 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1">
                    <span className="text-[#991B1B]">{hoveredHour.label} WIB</span>
                    <span>·</span>
                    <span>
                      {format(u.tooltipUnits, {
                        avg: hoveredHour.avgUsedUnits.toFixed(2),
                        peak: hoveredHour.peakUsedUnits,
                      })}
                    </span>
                    <span>·</span>
                    <span>
                      {format(u.tooltipOccupancy, {
                        pct: hoveredHour.occupancyPct.toFixed(1),
                      })}
                    </span>
                  </span>
                ) : (
                  <span className="text-[11px] font-medium text-slate-400">
                    {data.range.startDate} → {data.range.endDate} (WIB)
                  </span>
                )}
              </div>
            </div>

            <div className="mt-4 overflow-x-auto">
              <svg
                viewBox={`0 0 ${svgWidth} ${svgHeight}`}
                className="h-64 w-full min-w-[640px] select-none"
                role="img"
                aria-label={u.hourlyChartTitle}
              >
                {/* Horizontal grid lines */}
                {[0, 0.25, 0.5, 0.75, 1].map((ratio) => {
                  const y = padTop + plotH - ratio * plotH;
                  const val = Math.round(ratio * chartScale.maxY * 10) / 10;
                  return (
                    <g key={ratio}>
                      <line
                        x1={padLeft}
                        y1={y}
                        x2={svgWidth - padRight}
                        y2={y}
                        stroke="currentColor"
                        className="text-slate-200"
                        strokeWidth={1}
                      />
                      <text
                        x={padLeft - 6}
                        y={y + 3}
                        textAnchor="end"
                        className="fill-slate-400 font-mono text-[10px]"
                      >
                        {val}
                      </text>
                    </g>
                  );
                })}

                {/* Bars for hours 0..23 */}
                {data.hourly.map((point, idx) => {
                  const slotW = plotW / 24;
                  const barW = Math.max(12, slotW - 8);
                  const x = padLeft + idx * slotW + (slotW - barW) / 2;
                  const barH = (point.avgUsedUnits / chartScale.maxY) * plotH;
                  const y = padTop + plotH - barH;
                  const isPeak = point.hour === data.summary.peakWindow.hour && point.avgUsedUnits > 0;
                  const isHigh = point.occupancyPct >= 80;
                  const fill = isPeak || isHigh ? '#991B1B' : point.occupancyPct >= 50 ? '#DC2626' : '#64748B';

                  return (
                    <g
                      key={point.hour}
                      className="cursor-pointer"
                      onMouseEnter={() => setHoveredHour(point)}
                      onMouseLeave={() => setHoveredHour(null)}
                      onFocus={() => setHoveredHour(point)}
                      tabIndex={0}
                    >
                      <title>
                        {`${point.label} WIB — ${point.avgUsedUnits.toFixed(2)} unit (${point.occupancyPct.toFixed(1)}%)`}
                      </title>
                      <rect
                        x={x}
                        y={Math.max(padTop, y)}
                        width={barW}
                        height={Math.max(2, barH)}
                        rx={3}
                        fill={fill}
                        opacity={hoveredHour && hoveredHour.hour !== point.hour ? 0.55 : 1}
                      />
                      {idx % 2 === 0 && (
                        <text
                          x={x + barW / 2}
                          y={svgHeight - 14}
                          textAnchor="middle"
                          className="fill-slate-500 font-mono text-[10px]"
                        >
                          {String(point.hour).padStart(2, '0')}
                        </text>
                      )}
                    </g>
                  );
                })}

                {/* Horizontal capacity reference line */}
                {chartScale.yCap > 0 && (
                  <g>
                    <line
                      x1={padLeft}
                      y1={capY}
                      x2={svgWidth - padRight}
                      y2={capY}
                      stroke="#991B1B"
                      strokeWidth={1.75}
                      strokeDasharray="6 4"
                    />
                    <rect
                      x={svgWidth - padRight - 178}
                      y={Math.max(4, capY - 20)}
                      width={176}
                      height={16}
                      rx={4}
                      fill="#991B1B"
                    />
                    <text
                      x={svgWidth - padRight - 90}
                      y={Math.max(15, capY - 9)}
                      textAnchor="middle"
                      className="fill-white font-mono text-[9px] font-semibold"
                    >
                      {format(u.referenceCapacityLabel, { cap: data.capacity.activeFleet })}
                    </text>
                  </g>
                )}
              </svg>
            </div>
          </section>

          {/* Weekly Peak Heatmap (Mon-Sun x 00-23 WIB) */}
          <section className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5">
            <div className="flex flex-col justify-between gap-2 sm:flex-row sm:items-center">
              <div>
                <h2 className="text-sm font-semibold tracking-tight text-slate-900">
                  {u.heatmapTitle}
                </h2>
                <p className="mt-0.5 text-xs text-slate-500">{u.heatmapSub}</p>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-[11px] font-medium text-slate-500">
                {hoveredCell ? (
                  <span className="rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 font-mono font-semibold text-slate-800 tabular-nums">
                    {hoveredCell.dayName} {String(hoveredCell.hour).padStart(2, '0')}:00 WIB ·{' '}
                    {hoveredCell.avgUsedUnits.toFixed(2)} unit ({hoveredCell.occupancyPct.toFixed(1)}%)
                  </span>
                ) : (
                  <div className="flex items-center gap-1.5">
                    <span>{u.heatmapLess}</span>
                    <span className="size-3 rounded bg-slate-100 border border-slate-200" />
                    <span className="size-3 rounded bg-rose-100" />
                    <span className="size-3 rounded bg-rose-300" />
                    <span className="size-3 rounded bg-brand-600" />
                    <span className="size-3 rounded bg-[#991B1B]" />
                    <span>{u.heatmapMore}</span>
                  </div>
                )}
              </div>
            </div>

            <div className="mt-4 overflow-x-auto">
              <div className="min-w-[680px] space-y-1">
                {/* Hour column headers */}
                <div className="grid grid-cols-[72px_repeat(24,minmax(0,1fr))] gap-1 text-center font-mono text-[10px] font-semibold text-slate-400">
                  <div />
                  {Array.from({ length: 24 }, (_, h) => (
                    <div key={h}>{String(h).padStart(2, '0')}</div>
                  ))}
                </div>

                {data.heatmap.map((row) => (
                  <div
                    key={row.weekday}
                    className="grid grid-cols-[72px_repeat(24,minmax(0,1fr))] items-center gap-1"
                  >
                    <span className="truncate pr-2 text-xs font-semibold text-slate-700">
                      {row.dayName}
                    </span>
                    {row.hours.map((cell) => (
                      <button
                        key={cell.hour}
                        type="button"
                        onMouseEnter={() =>
                          setHoveredCell({
                            dayName: row.dayName,
                            hour: cell.hour,
                            avgUsedUnits: cell.avgUsedUnits,
                            occupancyPct: cell.occupancyPct,
                          })
                        }
                        onFocus={() =>
                          setHoveredCell({
                            dayName: row.dayName,
                            hour: cell.hour,
                            avgUsedUnits: cell.avgUsedUnits,
                            occupancyPct: cell.occupancyPct,
                          })
                        }
                        onMouseLeave={() => setHoveredCell(null)}
                        title={`${row.dayName} ${String(cell.hour).padStart(2, '0')}:00 WIB — ${cell.avgUsedUnits.toFixed(2)} unit (${cell.occupancyPct.toFixed(1)}%)`}
                        className={`h-7 w-full rounded font-mono text-[9px] font-semibold tabular-nums transition-transform hover:scale-105 ${getHeatmapCellClass(
                          cell.occupancyPct
                        )}`}
                      >
                        {cell.avgUsedUnits > 0 ? cell.avgUsedUnits.toFixed(1) : ''}
                      </button>
                    ))}
                  </div>
                ))}
              </div>
            </div>
          </section>
        </>
      ) : (
        <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-xs text-slate-500">
          {u.noData}
        </div>
      )}
    </div>
  );
}
