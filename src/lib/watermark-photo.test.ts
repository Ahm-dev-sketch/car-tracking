import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildWatermarkLines,
  formatWibWatermarkTimestamp,
  getFuelLevelDisplayLabel,
} from './watermark-photo';

describe('watermark-photo helper', () => {
  it('formats UTC timestamps deterministically in Asia/Jakarta (WIB)', () => {
    const utcDate = new Date('2026-12-07T02:15:30.000Z');
    expect(formatWibWatermarkTimestamp(utcDate)).toBe('07 Dec 2026 09:15:30 WIB');
  });

  it('builds complete 3-line PRE-TRIP watermark with GPS coordinates and accuracy', () => {
    const [line1, line2, line3] = buildWatermarkLines({
      phase: 'PRE_TRIP',
      capturedAt: new Date('2026-12-07T02:15:30.000Z'),
      bookingCode: 'BK-2026-0042',
      plateNumber: 'B 1234 KC',
      driverName: 'Budi Santoso',
      lat: -6.245123,
      lng: 106.882345,
      accuracyM: 12.4,
      odometerKm: 48210,
      fuelLevel: 'THREE_QUARTERS',
    });

    expect(line1).toBe('KCIC FLEET • PRE-TRIP | 07 Dec 2026 09:15:30 WIB');
    expect(line2).toBe('BK-2026-0042 • B 1234 KC • Driver: Budi Santoso');
    expect(line3).toBe('GPS: -6.24512, 106.88235 (±12m) • ODO: 48210 km | BBM: 3/4');
  });

  it('builds POST-TRIP watermark with GPS: Unavailable fallback when location is denied', () => {
    const [line1, line2, line3] = buildWatermarkLines({
      phase: 'POST_TRIP',
      capturedAt: new Date('2026-12-07T04:45:05.000Z'),
      bookingCode: null,
      plateNumber: 'D 8899 XY',
      driverName: 'Siti Aminah',
      lat: null,
      lng: null,
      accuracyM: null,
      odometerKm: 48245,
      fuelLevel: 'HALF',
    });

    expect(line1).toBe('KCIC FLEET • POST-TRIP | 07 Dec 2026 11:45:05 WIB');
    expect(line2).toBe('AD-HOC • D 8899 XY • Driver: Siti Aminah');
    expect(line3).toBe('GPS: Unavailable • ODO: 48245 km | BBM: 1/2');
  });

  it('omits the fuel segment when no fuel level is recorded', () => {
    const [, , line3] = buildWatermarkLines({
      phase: 'PRE_TRIP',
      capturedAt: new Date('2026-12-07T02:15:30.000Z'),
      bookingCode: 'BK-2026-0042',
      plateNumber: 'B 1234 KC',
      driverName: 'Budi Santoso',
      lat: -6.245123,
      lng: 106.882345,
      accuracyM: 12.4,
      odometerKm: 48210,
      fuelLevel: null,
    });

    expect(line3).toBe('GPS: -6.24512, 106.88235 (±12m) • ODO: 48210 km');
  });

  it('translates fuel levels cleanly in both Indonesian and English', () => {
    expect(getFuelLevelDisplayLabel('EMPTY', 'id')).toBe('Kosong (E)');
    expect(getFuelLevelDisplayLabel('FULL', 'en')).toBe('Full (F)');
    expect(getFuelLevelDisplayLabel(null, 'id')).toBe('—');
  });
});

describe('InAppMeterCameraModal anti-gallery enforcement', () => {
  it('never renders a file/gallery <input type="file"> element', () => {
    const modalSource = readFileSync(
      path.join(process.cwd(), 'src/components/driver/InAppMeterCameraModal.tsx'),
      'utf-8'
    );
    expect(modalSource).toContain('navigator.mediaDevices.getUserMedia');
    expect(modalSource).not.toMatch(/<input[^>]*type\s*=\s*["']file["']/i);
    expect(modalSource).not.toMatch(/\baccept\s*=\s*["']image/i);
  });
});
