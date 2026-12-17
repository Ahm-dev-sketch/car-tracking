const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export function formatWibDateKey(input: Date | string = new Date()): string {
  const date = typeof input === 'string' ? new Date(input) : input;
  const shifted = new Date(date.getTime() + WIB_OFFSET_MS);
  return shifted.toISOString().slice(0, 10);
}

export function getWibYear(input: Date | string = new Date()): number {
  return Number(formatWibDateKey(input).slice(0, 4));
}

export function wibDateKeyToUtcDateColumn(dateKey: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
    throw new Error(`Invalid WIB date key: ${dateKey}`);
  }
  return new Date(`${dateKey}T00:00:00.000Z`);
}

export function wibDateKeyToStartTimestamp(dateKey: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
    throw new Error(`Invalid WIB date key: ${dateKey}`);
  }
  return new Date(`${dateKey}T00:00:00.000+07:00`);
}

export function wibDateKeyToEndTimestamp(dateKey: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
    throw new Error(`Invalid WIB date key: ${dateKey}`);
  }
  return new Date(`${dateKey}T23:59:59.999+07:00`);
}

export function addDaysWibKey(dateKey: string, deltaDays: number): string {
  const base = wibDateKeyToUtcDateColumn(dateKey);
  return new Date(base.getTime() + deltaDays * DAY_MS).toISOString().slice(0, 10);
}

export function enumerateWibDateKeys(startKey: string, endKey: string): string[] {
  const start = wibDateKeyToUtcDateColumn(startKey).getTime();
  const end = wibDateKeyToUtcDateColumn(endKey).getTime();
  if (end < start) return [];
  const keys: string[] = [];
  for (let ts = start; ts <= end; ts += DAY_MS) {
    keys.push(new Date(ts).toISOString().slice(0, 10));
  }
  return keys;
}

/** Returns Monday=0 .. Sunday=6 for a YYYY-MM-DD key. */
export function getWibWeekdayIndex(dateKey: string): number {
  const utcDay = wibDateKeyToUtcDateColumn(dateKey).getUTCDay(); // 0=Sun..6=Sat
  return (utcDay + 6) % 7;
}

export type PeriodPreset = 'today' | '7d' | '30d' | 'month' | 'custom';

export function resolveWibDateRange(options: {
  preset?: string | null;
  startDate?: string | null;
  endDate?: string | null;
  now?: Date;
}): { startKey: string; endKey: string; preset: PeriodPreset } {
  const todayKey = formatWibDateKey(options.now ?? new Date());
  const rawPreset = (options.preset || '').toLowerCase();

  if (options.startDate && options.endDate && (rawPreset === 'custom' || !rawPreset)) {
    const startKey = /^\d{4}-\d{2}-\d{2}$/.test(options.startDate) ? options.startDate : todayKey;
    const endKey = /^\d{4}-\d{2}-\d{2}$/.test(options.endDate) ? options.endDate : todayKey;
    return startKey <= endKey
      ? { startKey, endKey, preset: 'custom' }
      : { startKey: endKey, endKey: startKey, preset: 'custom' };
  }

  if (rawPreset === 'today') {
    return { startKey: todayKey, endKey: todayKey, preset: 'today' };
  }
  if (rawPreset === '30d') {
    return { startKey: addDaysWibKey(todayKey, -29), endKey: todayKey, preset: '30d' };
  }
  if (rawPreset === 'month') {
    return { startKey: `${todayKey.slice(0, 7)}-01`, endKey: todayKey, preset: 'month' };
  }

  return { startKey: addDaysWibKey(todayKey, -6), endKey: todayKey, preset: '7d' };
}

export function getWibDayNameId(dateKey: string): string {
  const names = ['Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu', 'Minggu'];
  return names[getWibWeekdayIndex(dateKey)] ?? '-';
}
