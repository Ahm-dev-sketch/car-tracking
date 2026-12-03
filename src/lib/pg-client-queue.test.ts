import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { wrapClientSequentialQueries } from './pg-client-queue';

describe('wrapClientSequentialQueries', () => {
  it('serializes concurrent promise queries on one pg PoolClient and restores on release', async () => {
    let inFlight = 0;
    let overlapCount = 0;
    const order: string[] = [];

    const rawQuery = vi.fn(async (sql: string) => {
      inFlight += 1;
      if (inFlight > 1) overlapCount += 1;
      order.push(`start:${sql}`);
      await new Promise((resolve) => setTimeout(resolve, sql === 'q1' ? 20 : 5));
      order.push(`end:${sql}`);
      inFlight -= 1;
      return { rows: [sql] };
    });
    const rawRelease = vi.fn();

    const fakeClient = {
      query: rawQuery,
      release: rawRelease,
    } as unknown as pg.PoolClient;

    const wrapped = wrapClientSequentialQueries(fakeClient);

    const [r1, r2, r3] = await Promise.all([
      (wrapped.query as unknown as (sql: string) => Promise<{ rows: string[] }>)('q1'),
      (wrapped.query as unknown as (sql: string) => Promise<{ rows: string[] }>)('q2'),
      (wrapped.query as unknown as (sql: string) => Promise<{ rows: string[] }>)('q3'),
    ]);

    expect(overlapCount).toBe(0);
    expect(order).toEqual(['start:q1', 'end:q1', 'start:q2', 'end:q2', 'start:q3', 'end:q3']);
    expect(r1.rows).toEqual(['q1']);
    expect(r2.rows).toEqual(['q2']);
    expect(r3.rows).toEqual(['q3']);

    wrapped.release();
    expect(rawRelease).toHaveBeenCalledOnce();
    expect(wrapped.query).not.toBe(rawQuery); // bound original restored cleanly
  });
});
