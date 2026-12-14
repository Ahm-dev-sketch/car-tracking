'use client';

import { useCallback, useEffect, useRef } from 'react';
import { usePathname } from 'next/navigation';
import { useSession } from 'next-auth/react';
import { useGeolocation, type GeoPoint } from '@/hooks/useGeolocation';
import { fetchJson, isOfflineError } from '@/lib/fetch-json';
import { enqueueOfflineAction, getSnapshot } from '@/lib/offline-sync';

/**
 * Keeps driver GPS telemetry and hub-scope synchronization alive when the
 * driver navigates to secondary `/driver/*` pages (`/driver/history`,
 * `/driver/vehicle`) so switching tabs does not interrupt live tracking.
 * On `/driver`, `DriverDashboardPage` directly owns the foreground tracker.
 */
export function DriverBackgroundTracker() {
  const pathname = usePathname();
  const { status } = useSession();
  const isMainConsole = pathname === '/driver';
  const dutyStatus = getSnapshot<'AVAILABLE' | 'OFFLINE' | 'ON_TRIP'>('driver_duty_status');
  const activeTrip = getSnapshot<{ id: string }>('driver_active_trip');
  const shouldTrack =
    status === 'authenticated' &&
    !isMainConsole &&
    (Boolean(activeTrip) || dutyStatus === 'ON_TRIP' || dutyStatus === 'AVAILABLE');

  const lastHubPingAtRef = useRef(0);

  const handleFlush = useCallback(async (batch: GeoPoint[]) => {
    if (batch.length === 0) return;
    const latest = batch[batch.length - 1];
    const hasActiveTrip = Boolean(getSnapshot<{ id: string }>('driver_active_trip'));

    if (hasActiveTrip) {
      try {
        await fetchJson('/api/tracking/locations', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ points: batch }),
        });
        return;
      } catch (err) {
        if (isOfflineError(err)) {
          enqueueOfflineAction('DRIVER_LOCATION_PING', {
            endpoint: '/api/tracking/locations',
            method: 'POST',
            payload: { points: batch },
          });
          return;
        }
      }
    }

    const now = Date.now();
    if (now - lastHubPingAtRef.current < 20_000) return;
    lastHubPingAtRef.current = now;

    try {
      await fetchJson('/api/driver/location', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          lat: latest.lat,
          lng: latest.lng,
          accuracyM: latest.accuracyM,
        }),
      });
    } catch {
      // Non-blocking background sync
    }
  }, []);

  const { isTracking, startTracking, stopTracking } = useGeolocation({
    intervalSec: activeTrip ? 5 : 25,
    wakeLockEnabled: Boolean(activeTrip),
    minDistanceMeters: 15,
    heartbeatIntervalSec: activeTrip ? 15 : 45,
    onFlush: handleFlush,
  });

  useEffect(() => {
    if (shouldTrack && !isTracking) {
      startTracking();
    } else if (!shouldTrack && isTracking) {
      stopTracking();
    }
  }, [shouldTrack, isTracking, startTracking, stopTracking]);

  return null;
}
