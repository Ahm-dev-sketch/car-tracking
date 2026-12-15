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
  totalRequests?: number;
  unmetRequests?: number;
  avgRequestsPerDay?: number;
}

interface HeatmapDayRow {
  weekday: number;
  dayName: string;
  hours: Array<{
    hour: number;
    avgUsedUnits: number;
    occupancyPct: number;
    tripCount?: number;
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

interface NormalizedHourPoint extends HourlyLoadPoint {
  totalRequests: number;
  unmetRequests: number;
  avgRequestsPerDay: number;
}

interface HeatmapBlockCell {
  weekday: number;
  dayName: string;
  startHour: number;
  endHour: number;
  windowLabel: string;
  shortLabel: string;
  tripCount: number;
  avgUsedUnits: number;
  occupancyPct: number;
}

const WEEKDAY_NAMES_EN = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const WEEKDAY_NAMES_ID = ['Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu', 'Minggu'];

function getHeatmapBlockClass(tripCount: number, maxBlockTrips: number): string {
  if (tripCount <= 0 || maxBlockTrips <= 0) {
    return 'border border-slate-200/80 bg-slate-50 text-slate-300';
  }
  const ratio = tripCount / maxBlockTrips;
  if (ratio < 0.25) {
    return 'border border-rose-200 bg-rose-50 text-rose-800';
  }
  if (ratio < 0.5) {
    return 'border border-rose-300 bg-rose-200 text-rose-950';
  }
  if (ratio < 0.8) {
    return 'border border-brand-700 bg-brand-600 text-white';
  }
  return 'border border-[#7F1D1D] bg-[#991B1B] text-white';
}

function pad2(hour: number): string {
  return String(hour).padStart(2, '0');
}

export function FleetUtilizationPanel({ locations }: { locations: LocationItem[] }) {
  const { locale, t, format } = useTranslation();
  const u = t.adminPages.vehicles.utilization;

  const todayWib = useMemo(() => formatWibDateKey(new Date()), []);
  const [preset, setPreset] = useState<'7d' | '30d' | 'month' | 'custom'>('7d');
  const [customStart, setCustomStart] = useState(() => addDaysWibKey(todayWib, -6));
  const [customEnd, setCustomEnd] = useState(() => todayWib);
  const [locationId, setLocationId] = useState('');
  const [show24h, setShow24h] = useState(false);
  const [data, setData] = useState<UtilizationResponse | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [hoveredHour, setHoveredHour] = useState<NormalizedHourPoint | null>(null);
  const [hoveredCell, setHoveredCell] = useState<HeatmapBlockCell | null>(null);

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

  const normalizedHourly = useMemo<NormalizedHourPoint[]>(() => {
    if (!data) return [];
    const dayCount = Math.max(1, data.range.dayCount);
    return data.hourly.map((point) => {
      const fallbackRequests =
        point.totalRequests !== undefined
          ? point.totalRequests
          : Math.round(point.avgUsedUnits * dayCount);
      const avgReq =
        point.avgRequestsPerDay !== undefined
          ? point.avgRequestsPerDay
          : Math.round((fallbackRequests / dayCount) * 100) / 100;
      return {
        ...point,
        totalRequests: fallbackRequests,
        unmetRequests: point.unmetRequests ?? 0,
        avgRequestsPerDay: avgReq,
      };
    });
  }, [data]);

  const visibleHourly = useMemo(() => {
    if (show24h) return normalizedHourly;
    return normalizedHourly.filter((p) => p.hour >= 5 && p.hour <= 22);
  }, [normalizedHourly, show24h]);

  // Dynamic Y-axis scaling based on actual peak bar height (never squashed to fleet capacity)
  const chartScale = useMemo(() => {
    const maxVal = visibleHourly.reduce(
      (acc, h) => Math.max(acc, h.totalRequests, h.unmetRequests),
      0
    );
    const maxY = Math.max(5, Math.ceil(maxVal * 1.25));
    const step = maxY <= 10 ? 2 : Math.ceil(maxY / 5);
    const ticks: number[] = [];
    for (let v = 0; v <= maxY; v += step) {
      ticks.push(v);
    }
    if (ticks[ticks.length - 1] < maxY) {
      ticks.push(maxY);
    }
    return { maxY, ticks };
  }, [visibleHourly]);

  // Auto-generated 1-sentence operational insight callout
  const demandInsight = useMemo(() => {
    if (!data || normalizedHourly.length === 0) return '';
    const maxReq = Math.max(...normalizedHourly.map((h) => h.totalRequests));
    if (maxReq <= 0) {
      return u.insightNoActivity;
    }

    const threshold = Math.max(1, maxReq * 0.5);
    // Find best contiguous peak window
    let bestStart = 0;
    let bestEnd = 0;
    let bestSum = -1;
    let curStart = -1;
    let curSum = 0;

    for (let i = 0; i < normalizedHourly.length; i++) {
      if (normalizedHourly[i].totalRequests >= threshold) {
        if (curStart === -1) curStart = i;
        curSum += normalizedHourly[i].totalRequests;
        if (curSum > bestSum) {
          bestSum = curSum;
          bestStart = curStart;
          bestEnd = i;
        }
      } else {
        curStart = -1;
        curSum = 0;
      }
    }

    const windowPoints = normalizedHourly.slice(bestStart, bestEnd + 1);
    const avgRates = windowPoints.map((p) => p.avgRequestsPerDay);
    const avgMin = Math.min(...avgRates).toFixed(1);
    const avgMax = Math.max(...avgRates).toFixed(1);
    const peakTotal = windowPoints.reduce((acc, p) => acc + p.totalRequests, 0);
    const peakUnmet = windowPoints.reduce((acc, p) => acc + p.unmetRequests, 0);

    const startLabel = `${pad2(normalizedHourly[bestStart].hour)}:00`;
    const endLabel = `${pad2((normalizedHourly[bestEnd].hour + 1) % 24)}:00`;

    if (peakUnmet > 0) {
      return format(u.insightWithPeak, {
        start: startLabel,
        end: endLabel,
        avgMin,
        avgMax,
        peakTotal,
        unmet: peakUnmet,
      });
    }
    return format(u.insightPeakNoUnmet, {
      start: startLabel,
      end: endLabel,
      avgMin,
      avgMax,
      peakTotal,
    });
  }, [data, normalizedHourly, format, u]);

  // Grouped 2-hour blocks for clean, readable weekly heatmap
  const heatmapView = useMemo(() => {
    if (!data) {
      return {
        blocks: [] as Array<{ startHour: number; endHour: number; shortLabel: string; windowLabel: string }>,
        rows: [] as Array<{ weekday: number; dayName: string; cells: HeatmapBlockCell[] }>,
        maxBlockTrips: 0,
        busiestLabel: u.busiestNone,
      };
    }

    const startH = show24h ? 0 : 6;
    const endH = show24h ? 24 : 22;
    const blocks: Array<{ startHour: number; endHour: number; shortLabel: string; windowLabel: string }> = [];
    for (let h = startH; h < endH; h += 2) {
      blocks.push({
        startHour: h,
        endHour: h + 2,
        shortLabel: `${pad2(h)}–${pad2(h + 2)}`,
        windowLabel: `${pad2(h)}:00–${pad2(h + 2)}:00`,
      });
    }

    const dayNames = locale === 'en' ? WEEKDAY_NAMES_EN : WEEKDAY_NAMES_ID;
    let maxBlockTrips = 0;

    const rows = data.heatmap.map((row) => {
      const displayDay = dayNames[row.weekday] ?? row.dayName;
      const cells: HeatmapBlockCell[] = blocks.map((blk) => {
        const slice = row.hours.filter((cell) => cell.hour >= blk.startHour && cell.hour < blk.endHour);
        const tripCount = slice.reduce(
          (acc, cell) => acc + (cell.tripCount !== undefined ? cell.tripCount : Math.round(cell.avgUsedUnits)),
          0
        );
        const avgUsedUnits =
          slice.length > 0
            ? Math.round((slice.reduce((acc, c) => acc + c.avgUsedUnits, 0) / slice.length) * 100) / 100
            : 0;
        const occupancyPct =
          slice.length > 0 ? Math.max(...slice.map((c) => c.occupancyPct)) : 0;

        if (tripCount > maxBlockTrips) maxBlockTrips = tripCount;

        return {
          weekday: row.weekday,
          dayName: displayDay,
          startHour: blk.startHour,
          endHour: blk.endHour,
          windowLabel: blk.windowLabel,
          shortLabel: blk.shortLabel,
          tripCount,
          avgUsedUnits,
          occupancyPct,
        };
      });
      return { weekday: row.weekday, dayName: displayDay, cells };
    });

    let busiestLabel = u.busiestNone;
    if (maxBlockTrips > 0) {
      const allCells = rows.flatMap((r) => r.cells);
      const topCells = allCells.filter((c) => c.tripCount === maxBlockTrips);
      const topWindow = topCells[0]?.windowLabel ?? '';
      const topDays = Array.from(
        new Set(topCells.filter((c) => c.windowLabel === topWindow).map((c) => c.dayName))
      );
      busiestLabel = format(u.busiestSummary, {
        days: topDays.slice(0, 2).join(' & '),
        window: topWindow,
        count: maxBlockTrips,
      });
    }

    return { blocks, rows, maxBlockTrips, busiestLabel };
  }, [data, show24h, locale, format, u.busiestNone, u.busiestSummary]);

  const svgWidth = 860;
  const svgHeight = 264;
  const padLeft = 36;
  const padRight = 18;
  const padTop = 28;
  const padBottom = 38;
  const plotW = svgWidth - padLeft - padRight;
  const plotH = svgHeight - padTop - padBottom;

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
              className={`h-9 cursor-pointer rounded-lg px-3 text-xs font-semibold transition-colors ${
                preset === item.id
                  ? 'bg-[#991B1B] text-white'
                  : 'border border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
              }`}
            >
              {item.label}
            </button>
          ))}

          {preset === 'custom' && (
            <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:pl-1">
              <label className="flex w-full min-w-0 items-center gap-1.5 text-[11px] font-medium text-slate-600 sm:w-auto">
                <span className="shrink-0">{u.startDateLabel}</span>
                <input
                  type="date"
                  value={customStart}
                  max={customEnd}
                  onChange={(e) => setCustomStart(e.target.value)}
                  className="h-9 w-full min-w-0 rounded-lg border border-slate-300 bg-white px-2.5 !py-1 font-mono text-xs text-slate-800 sm:w-auto"
                />
              </label>
              <label className="flex w-full min-w-0 items-center gap-1.5 text-[11px] font-medium text-slate-600 sm:w-auto">
                <span className="shrink-0">{u.endDateLabel}</span>
                <input
                  type="date"
                  value={customEnd}
                  min={customStart}
                  max={todayWib}
                  onChange={(e) => setCustomEnd(e.target.value)}
                  className="h-9 w-full min-w-0 rounded-lg border border-slate-300 bg-white px-2.5 !py-1 font-mono text-xs text-slate-800 sm:w-auto"
                />
              </label>
            </div>
          )}
        </div>

        <div className="flex w-full min-w-0 items-center gap-2 sm:w-auto sm:gap-2.5">
          <span className="shrink-0 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
            {u.hubFilterLabel}
          </span>
          <select
            value={locationId}
            onChange={(e) => setLocationId(e.target.value)}
            className="h-9 w-full min-w-0 cursor-pointer rounded-lg border border-slate-300 bg-white px-2.5 !py-1 text-xs font-medium text-slate-800 focus:border-brand-600 focus:outline-none sm:w-auto"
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

          {/* Dynamic-Scale Hourly Fleet Demand Chart */}
          <section className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5">
            <div className="flex flex-col justify-between gap-3 lg:flex-row lg:items-start">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-sm font-semibold tracking-tight text-slate-900">
                    {u.hourlyChartTitle}
                  </h2>
                  <span className="inline-flex items-center rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 font-mono text-[11px] font-semibold text-slate-700 tabular-nums">
                    {format(u.capacityBadge, { cap: data.capacity.activeFleet })}
                  </span>
                </div>
                <p className="text-xs text-slate-500">{u.hourlyChartSub}</p>
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                {/* Legend */}
                <div className="flex items-center gap-3 text-[11px] font-medium text-slate-600">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="size-2.5 rounded-xs bg-[#991B1B]" aria-hidden="true" />
                    <span>{u.seriesScheduled}</span>
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="size-2.5 rounded-xs bg-amber-500" aria-hidden="true" />
                    <span>{u.seriesUnmet}</span>
                  </span>
                </div>

                {/* Operational vs 24h Toggle */}
                <div className="inline-flex items-center rounded-lg bg-slate-100 p-0.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setShow24h(false)}
                    className={`h-7 cursor-pointer rounded-md px-2.5 font-medium transition-colors ${
                      !show24h ? 'bg-white font-semibold text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {u.rangeOperationalBtn}
                  </button>
                  <button
                    type="button"
                    onClick={() => setShow24h(true)}
                    className={`h-7 cursor-pointer rounded-md px-2.5 font-medium transition-colors ${
                      show24h ? 'bg-white font-semibold text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {u.range24hBtn}
                  </button>
                </div>
              </div>
            </div>

            {/* 1-Sentence Operational Insight Callout + Hover Tooltip Bar */}
            <div className="mt-3 flex flex-col justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50/80 px-3 py-2 text-xs lg:flex-row lg:items-center">
              <div className="flex items-start gap-2 text-slate-700">
                <Icon name="info" className="mt-0.5 size-3.5 shrink-0 text-[#991B1B]" />
                <span className="font-medium leading-relaxed">{demandInsight}</span>
              </div>
              <div className="shrink-0 font-mono text-[11px] font-semibold text-slate-700 tabular-nums">
                {hoveredHour ? (
                  <span className="inline-flex flex-wrap items-center gap-2 rounded-md border border-slate-200 bg-white px-2.5 py-1">
                    <span className="text-[#991B1B]">{hoveredHour.label} WIB</span>
                    <span>·</span>
                    <span>
                      {format(u.tooltipRequests, {
                        total: hoveredHour.totalRequests,
                        avg: hoveredHour.avgRequestsPerDay.toFixed(1),
                      })}
                    </span>
                    {hoveredHour.unmetRequests > 0 && (
                      <>
                        <span>·</span>
                        <span className="text-amber-700">
                          {format(u.tooltipUnmet, { unmet: hoveredHour.unmetRequests })}
                        </span>
                      </>
                    )}
                    <span>·</span>
                    <span className="text-slate-500">
                      {format(u.tooltipFleetOcc, {
                        avg: hoveredHour.avgUsedUnits.toFixed(1),
                        cap: data.capacity.activeFleet,
                        pct: hoveredHour.occupancyPct.toFixed(1),
                      })}
                    </span>
                  </span>
                ) : (
                  <span className="text-slate-400">
                    {data.range.startDate} → {data.range.endDate} (WIB)
                  </span>
                )}
              </div>
            </div>

            <div className="mt-3 overflow-x-auto">
              <svg
                viewBox={`0 0 ${svgWidth} ${svgHeight}`}
                className="h-64 w-full min-w-[640px] select-none"
                role="img"
                aria-label={u.hourlyChartTitle}
              >
                {/* Dynamic integer grid lines */}
                {chartScale.ticks.map((tickVal) => {
                  const y = padTop + plotH - (tickVal / chartScale.maxY) * plotH;
                  return (
                    <g key={tickVal}>
                      <line
                        x1={padLeft}
                        y1={y}
                        x2={svgWidth - padRight}
                        y2={y}
                        stroke="currentColor"
                        className="text-slate-200"
                        strokeDasharray={tickVal === 0 ? undefined : '3 3'}
                        strokeWidth={1}
                      />
                      <text
                        x={padLeft - 8}
                        y={y + 3.5}
                        textAnchor="end"
                        className="fill-slate-400 font-mono text-[10px]"
                      >
                        {tickVal}
                      </text>
                    </g>
                  );
                })}

                {/* Dynamic dual-series bars for visible WIB hours */}
                {visibleHourly.map((point, idx) => {
                  const slotCount = Math.max(1, visibleHourly.length);
                  const slotW = plotW / slotCount;
                  const slotCenter = padLeft + idx * slotW + slotW / 2;
                  const hasUnmet = point.unmetRequests > 0;
                  const barGap = 2;
                  const maxSingleW = Math.min(26, slotW * 0.56);
                  const pairedBarW = Math.min(14, (slotW - 10) / 2);

                  const primaryW = hasUnmet ? pairedBarW : maxSingleW;
                  const primaryX = hasUnmet
                    ? slotCenter - pairedBarW - barGap / 2
                    : slotCenter - primaryW / 2;
                  const primaryH =
                    point.totalRequests > 0
                      ? Math.max(4, (point.totalRequests / chartScale.maxY) * plotH)
                      : 0;
                  const primaryY = padTop + plotH - primaryH;

                  const secondaryW = pairedBarW;
                  const secondaryX = slotCenter + barGap / 2;
                  const secondaryH =
                    hasUnmet ? Math.max(4, (point.unmetRequests / chartScale.maxY) * plotH) : 0;
                  const secondaryY = padTop + plotH - secondaryH;

                  const dimOthers = Boolean(hoveredHour && hoveredHour.hour !== point.hour);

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
                        {`${point.label} WIB — ${point.totalRequests} requests (${point.avgRequestsPerDay.toFixed(1)}/day), ${point.unmetRequests} unmet · ${point.avgUsedUnits.toFixed(1)}/${data.capacity.activeFleet} units (${point.occupancyPct.toFixed(1)}%)`}
                      </title>

                      {/* Hover column guide */}
                      <rect
                        x={padLeft + idx * slotW + 2}
                        y={padTop}
                        width={Math.max(4, slotW - 4)}
                        height={plotH}
                        rx={4}
                        fill="currentColor"
                        className={hoveredHour?.hour === point.hour ? 'text-slate-100/80' : 'text-transparent'}
                      />

                      {/* Baseline tick bar for 0-request slots */}
                      {point.totalRequests === 0 && (
                        <rect
                          x={slotCenter - maxSingleW / 2}
                          y={padTop + plotH - 2}
                          width={maxSingleW}
                          height={2}
                          rx={1}
                          fill="#E2E8F0"
                        />
                      )}

                      {/* Primary Bar: Total Scheduled Requests */}
                      {point.totalRequests > 0 && (
                        <>
                          <rect
                            x={primaryX}
                            y={Math.max(padTop, primaryY)}
                            width={primaryW}
                            height={primaryH}
                            rx={3}
                            fill="#991B1B"
                            opacity={dimOthers ? 0.45 : 1}
                          />
                          <text
                            x={primaryX + primaryW / 2}
                            y={Math.max(padTop - 5, primaryY - 5)}
                            textAnchor="middle"
                            className="fill-slate-800 font-mono text-[10px] font-bold"
                            opacity={dimOthers ? 0.45 : 1}
                          >
                            {point.totalRequests}
                          </text>
                        </>
                      )}

                      {/* Secondary Bar: Cancelled / Unmet Requests */}
                      {hasUnmet && (
                        <>
                          <rect
                            x={secondaryX}
                            y={Math.max(padTop, secondaryY)}
                            width={secondaryW}
                            height={secondaryH}
                            rx={3}
                            fill="#D97706"
                            opacity={dimOthers ? 0.45 : 1}
                          />
                          <text
                            x={secondaryX + secondaryW / 2}
                            y={Math.max(padTop - 5, secondaryY - 5)}
                            textAnchor="middle"
                            className="fill-amber-700 font-mono text-[10px] font-bold"
                            opacity={dimOthers ? 0.45 : 1}
                          >
                            {point.unmetRequests}
                          </text>
                        </>
                      )}

                      {/* Hour label */}
                      {(!show24h || idx % 2 === 0) && (
                        <text
                          x={slotCenter}
                          y={svgHeight - 14}
                          textAnchor="middle"
                          className={`font-mono text-[10px] ${
                            hoveredHour?.hour === point.hour
                              ? 'fill-[#991B1B] font-bold'
                              : 'fill-slate-500'
                          }`}
                        >
                          {pad2(point.hour)}:00
                        </text>
                      )}
                    </g>
                  );
                })}
              </svg>
            </div>
          </section>

          {/* Readable 2-Hour Operational Block Heatmap */}
          <section className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5">
            <div className="flex flex-col justify-between gap-2 sm:flex-row sm:items-start">
              <div>
                <h2 className="text-sm font-semibold tracking-tight text-slate-900">
                  {u.heatmapTitle}
                </h2>
                <p className="mt-0.5 text-xs text-slate-500">{u.heatmapSub}</p>
              </div>
              <div className="flex flex-wrap items-center gap-3 text-[11px] font-medium text-slate-600">
                <span className="inline-flex items-center gap-1.5 rounded-md border border-brand-200 bg-brand-50/70 px-2.5 py-1 font-semibold text-brand-800">
                  <Icon name="clock" className="size-3.5 text-[#991B1B]" />
                  <span>{heatmapView.busiestLabel}</span>
                </span>
                <div className="flex items-center gap-1.5">
                  <span>{u.heatmapLess}</span>
                  <span className="size-3 rounded border border-slate-200 bg-slate-50" />
                  <span className="size-3 rounded border border-rose-200 bg-rose-50" />
                  <span className="size-3 rounded border border-rose-300 bg-rose-200" />
                  <span className="size-3 rounded bg-brand-600" />
                  <span className="size-3 rounded bg-[#991B1B]" />
                  <span>{u.heatmapMore}</span>
                </div>
              </div>
            </div>

            {hoveredCell && (
              <div className="mt-2.5 inline-flex items-center gap-2 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 font-mono text-[11px] font-semibold text-slate-800 tabular-nums">
                {format(u.heatmapCellTooltip, {
                  day: hoveredCell.dayName,
                  window: hoveredCell.windowLabel,
                  count: hoveredCell.tripCount,
                  avg: hoveredCell.avgUsedUnits.toFixed(1),
                  pct: hoveredCell.occupancyPct.toFixed(1),
                })}
              </div>
            )}

            <div className="mt-4 overflow-x-auto">
              <div
                className="space-y-1.5"
                style={{ minWidth: show24h ? '780px' : '640px' }}
              >
                {/* 2-Hour Block Column Headers */}
                <div
                  className="grid items-center gap-1.5 text-center font-mono text-[11px] font-semibold text-slate-500"
                  style={{
                    gridTemplateColumns: `92px repeat(${heatmapView.blocks.length}, minmax(0, 1fr))`,
                  }}
                >
                  <div />
                  {heatmapView.blocks.map((blk) => (
                    <div key={blk.startHour} className="whitespace-nowrap py-1">
                      {blk.shortLabel}
                    </div>
                  ))}
                </div>

                {heatmapView.rows.map((row) => (
                  <div
                    key={row.weekday}
                    className="grid items-center gap-1.5"
                    style={{
                      gridTemplateColumns: `92px repeat(${heatmapView.blocks.length}, minmax(0, 1fr))`,
                    }}
                  >
                    <span className="truncate pr-2 text-xs font-semibold text-slate-700">
                      {row.dayName}
                    </span>
                    {row.cells.map((cell) => (
                      <button
                        key={cell.startHour}
                        type="button"
                        onMouseEnter={() => setHoveredCell(cell)}
                        onMouseLeave={() => setHoveredCell(null)}
                        onFocus={() => setHoveredCell(cell)}
                        title={format(u.heatmapCellTooltip, {
                          day: cell.dayName,
                          window: cell.windowLabel,
                          count: cell.tripCount,
                          avg: cell.avgUsedUnits.toFixed(1),
                          pct: cell.occupancyPct.toFixed(1),
                        })}
                        aria-label={format(u.heatmapCellTooltip, {
                          day: cell.dayName,
                          window: cell.windowLabel,
                          count: cell.tripCount,
                          avg: cell.avgUsedUnits.toFixed(1),
                          pct: cell.occupancyPct.toFixed(1),
                        })}
                        className={`flex h-9 cursor-pointer items-center justify-center rounded-md font-mono text-xs font-semibold tabular-nums transition-transform hover:scale-[1.03] focus-visible:outline-2 focus-visible:outline-brand-600 ${getHeatmapBlockClass(
                          cell.tripCount,
                          heatmapView.maxBlockTrips
                        )}`}
                      >
                        {cell.tripCount > 0 ? cell.tripCount : '—'}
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
