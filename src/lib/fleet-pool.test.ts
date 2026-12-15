import { describe, expect, it, vi } from 'vitest';
import {
  FLEET_POOL_PAGE_LIMIT,
  buildFleetPoolPageUrl,
  fetchFleetPoolVehicles,
  type FleetPoolVehicle,
} from './fleet-pool';
import { vehicleQuerySchema } from './validation';

function makeVehicle(id: string): FleetPoolVehicle {
  return {
    id,
    plateNumber: `B ${id.toUpperCase()} KCF`,
    brand: 'Toyota',
    model: 'Innova',
    status: 'AVAILABLE',
    homeLocation: { id: 'loc-halim', name: 'Halim', code: '102' },
    currentOperationalLocation: { id: 'loc-halim', name: 'Halim', code: '102' },
  };
}

describe('fleet-pool pagination loader', () => {
  it('builds /api/vehicles URLs within vehicleQuerySchema max(100) limit', () => {
    const allHubsUrl = buildFleetPoolPageUrl('', 1);
    expect(allHubsUrl).toBe('/api/vehicles?page=1&limit=100');

    const filteredUrl = buildFleetPoolPageUrl('loc-502', 2);
    expect(filteredUrl).toBe('/api/vehicles?locationId=loc-502&page=2&limit=100');

    const parsed = vehicleQuerySchema.parse({ page: '2', limit: String(FLEET_POOL_PAGE_LIMIT) });
    expect(parsed.limit).toBe(100);
    expect(parsed.page).toBe(2);
  });

  it('paginates through all pages (page = 1..totalPages) and deduplicates vehicles', async () => {
    const page1Vehicles = Array.from({ length: 100 }, (_, i) => makeVehicle(`v-${i + 1}`));
    const page2Vehicles = Array.from({ length: 100 }, (_, i) => makeVehicle(`v-${i + 101}`));
    // Include an overlapping vehicle ID between pages to verify deduplication
    const page3Vehicles = [makeVehicle('v-200'), ...Array.from({ length: 5 }, (_, i) => makeVehicle(`v-${i + 201}`))];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('page=1')) {
        return new Response(
          JSON.stringify({
            data: page1Vehicles,
            pagination: { page: 1, limit: 100, total: 205, totalPages: 3 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('page=2')) {
        return new Response(
          JSON.stringify({
            data: page2Vehicles,
            pagination: { page: 2, limit: 100, total: 205, totalPages: 3 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          data: page3Vehicles,
          pagination: { page: 3, limit: 100, total: 205, totalPages: 3 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const result = await fetchFleetPoolVehicles({
      locationFilter: 'loc-halim',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      '/api/vehicles?locationId=loc-halim&page=1&limit=100',
      expect.objectContaining({ cache: 'no-store' })
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      '/api/vehicles?locationId=loc-halim&page=2&limit=100',
      expect.objectContaining({ cache: 'no-store' })
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      '/api/vehicles?locationId=loc-halim&page=3&limit=100',
      expect.objectContaining({ cache: 'no-store' })
    );
    expect(result).toHaveLength(205);
    expect(result[0]?.id).toBe('v-1');
    expect(result[204]?.id).toBe('v-205');
  });

  it('throws a descriptive error when any page returns non-OK HTTP status instead of swallowing it', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('page=1')) {
        return new Response(
          JSON.stringify({
            data: [makeVehicle('v-1')],
            pagination: { page: 1, limit: 100, total: 120, totalPages: 2 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          error: { code: 'VALIDATION_ERROR', message: 'Invalid query limit' },
        }),
        { status: 400, statusText: 'Bad Request', headers: { 'Content-Type': 'application/json' } }
      );
    });

    await expect(
      fetchFleetPoolVehicles({
        fetchImpl: fetchMock as unknown as typeof fetch,
      })
    ).rejects.toThrow('HTTP 400: Invalid query limit');
  });

  it('caps pagination iterations at maxPages to prevent runaway loops', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const match = url.match(/page=(\d+)/);
      const page = Number(match?.[1] ?? 1);
      return new Response(
        JSON.stringify({
          data: [makeVehicle(`v-${page}`)],
          pagination: { page, limit: 100, total: 99999, totalPages: 999 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const result = await fetchFleetPoolVehicles({
      fetchImpl: fetchMock as unknown as typeof fetch,
      maxPages: 4,
    });

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(result).toHaveLength(4);
  });

  it('throws AbortError immediately if signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchMock = vi.fn();

    await expect(
      fetchFleetPoolVehicles({
        signal: controller.signal,
        fetchImpl: fetchMock as unknown as typeof fetch,
      })
    ).rejects.toThrow('Aborted');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
