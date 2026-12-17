import { Prisma } from '@prisma/client';

export type YearlySequenceKey = 'BK' | 'REL';

export interface YearlyCodeOptions {
  tx: Prisma.TransactionClient;
  key: YearlySequenceKey;
  year: number;
  fallbackCount: () => Promise<number>;
}

/**
 * Generates a human-readable code formatted as `{KEY}-{YYYY}-{0001}` using an atomic
 * per-year counter row in `yearly_sequences`, resetting automatically at 0001 each new year.
 */
export async function generateYearlyCode({
  tx,
  key,
  year,
  fallbackCount,
}: YearlyCodeOptions): Promise<string> {
  const prefix = `${key}-${year}-`;

  if (typeof tx.$queryRawUnsafe === 'function') {
    const rows = await Promise.resolve(
      tx.$queryRawUnsafe<Array<{ seq: bigint | number | string }>>(
        `INSERT INTO "yearly_sequences" ("key", "year", "last_value")
         VALUES ($1, $2, 1)
         ON CONFLICT ("key", "year")
         DO UPDATE SET "last_value" = "yearly_sequences"."last_value" + 1
         RETURNING "last_value" AS seq`,
        key,
        year
      )
    ).catch(() => null);

    if (Array.isArray(rows) && rows[0]?.seq != null) {
      const seqNum = Number(rows[0].seq);
      if (Number.isFinite(seqNum) && seqNum > 0) {
        return `${prefix}${String(seqNum).padStart(4, '0')}`;
      }
    }
  }

  const count = await fallbackCount();
  return `${prefix}${String(count + 1).padStart(4, '0')}`;
}
