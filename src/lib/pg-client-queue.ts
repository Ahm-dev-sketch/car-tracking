import type pg from 'pg';

/**
 * Serializes Promise-based `client.query()` calls on a single checked-out pg PoolClient
 * so concurrent @prisma/adapter-pg queries (for example inside interactive transactions)
 * never invoke `client.query()` while the underlying socket is already executing a query.
 */
export function wrapClientSequentialQueries(client: pg.PoolClient): pg.PoolClient {
  const originalQuery = client.query.bind(client);
  const originalRelease = client.release.bind(client);
  let queryQueue: Promise<unknown> = Promise.resolve();

  client.query = ((...args: unknown[]) => {
    if (typeof args[args.length - 1] === 'function') {
      return (originalQuery as (...qArgs: unknown[]) => unknown)(...args);
    }
    const run = () => (originalQuery as (...qArgs: unknown[]) => Promise<unknown>)(...args);
    const next = queryQueue.then(run, run);
    queryQueue = next.catch(() => {});
    return next;
  }) as typeof client.query;

  client.release = ((err?: Error | boolean) => {
    client.query = originalQuery as typeof client.query;
    client.release = originalRelease;
    queryQueue = Promise.resolve();
    return originalRelease(err);
  }) as typeof client.release;

  return client;
}
