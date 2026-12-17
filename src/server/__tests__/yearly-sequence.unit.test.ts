import { describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@prisma/client';
import { getWibYear } from '@/lib/jakarta-time';
import { generateYearlyCode } from '@/server/yearly-sequence';

describe('yearly-sequence & WIB year rollover', () => {
  it('resolves calendar year in Asia/Jakarta (WIB) across New Year boundaries', () => {
    expect(getWibYear(new Date('2026-12-31T16:59:59.999Z'))).toBe(2026);
    expect(getWibYear(new Date('2026-12-31T17:00:00.000Z'))).toBe(2027);
    expect(getWibYear(new Date('2027-12-31T17:00:00.000Z'))).toBe(2028);
  });

  it('uses atomic yearly_sequences upsert per (key, year) and resets at 0001 on new year', async () => {
    const counters = new Map<string, bigint>();
    const queryRawUnsafe = vi.fn(async (_sql: string, key: string, year: number) => {
      const mapKey = `${key}:${year}`;
      const next = (counters.get(mapKey) ?? BigInt(0)) + BigInt(1);
      counters.set(mapKey, next);
      return [{ seq: next }];
    });

    const tx = { $queryRawUnsafe: queryRawUnsafe } as unknown as Prisma.TransactionClient;
    const fallback = vi.fn(async () => 99);

    const bk2026a = await generateYearlyCode({ tx, key: 'BK', year: 2026, fallbackCount: fallback });
    const bk2026b = await generateYearlyCode({ tx, key: 'BK', year: 2026, fallbackCount: fallback });
    const bk2027a = await generateYearlyCode({ tx, key: 'BK', year: 2027, fallbackCount: fallback });
    const bk2028a = await generateYearlyCode({ tx, key: 'BK', year: 2028, fallbackCount: fallback });
    const rel2027a = await generateYearlyCode({ tx, key: 'REL', year: 2027, fallbackCount: fallback });

    expect(bk2026a).toBe('BK-2026-0001');
    expect(bk2026b).toBe('BK-2026-0002');
    expect(bk2027a).toBe('BK-2027-0001');
    expect(bk2028a).toBe('BK-2028-0001');
    expect(rel2027a).toBe('REL-2027-0001');
    expect(fallback).not.toHaveBeenCalled();
    expect(queryRawUnsafe).toHaveBeenCalledTimes(5);
  });

  it('falls back to per-year count when raw sequence query returns empty and handles >= 10000', async () => {
    const txEmpty = {
      $queryRawUnsafe: vi.fn().mockResolvedValue([]),
    } as unknown as Prisma.TransactionClient;

    const code2027 = await generateYearlyCode({
      tx: txEmpty,
      key: 'BK',
      year: 2027,
      fallbackCount: async () => 0,
    });
    expect(code2027).toBe('BK-2027-0001');

    const txLarge = {
      $queryRawUnsafe: vi.fn().mockResolvedValue([{ seq: BigInt(10005) }]),
    } as unknown as Prisma.TransactionClient;

    const codeLarge = await generateYearlyCode({
      tx: txLarge,
      key: 'BK',
      year: 2027,
      fallbackCount: async () => 0,
    });
    expect(codeLarge).toBe('BK-2027-10005');
  });
});
