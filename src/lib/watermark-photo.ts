export type FuelLevelValue = 'EMPTY' | 'QUARTER' | 'HALF' | 'THREE_QUARTERS' | 'FULL';

export type TripEvidencePhase = 'PRE_TRIP' | 'POST_TRIP';

export interface WatermarkMetadata {
  phase: TripEvidencePhase;
  capturedAt: Date;
  bookingCode?: string | null;
  plateNumber: string;
  driverName: string;
  lat?: number | null;
  lng?: number | null;
  accuracyM?: number | null;
  odometerKm: number;
  fuelLevel?: FuelLevelValue | null;
}

export const FUEL_LEVEL_OPTIONS: ReadonlyArray<{
  value: FuelLevelValue;
  short: string;
  labelId: string;
  labelEn: string;
  watermarkLabel: string;
}> = [
  { value: 'EMPTY', short: 'E', labelId: 'Kosong (E)', labelEn: 'Empty (E)', watermarkLabel: 'Empty (E)' },
  { value: 'QUARTER', short: '1/4', labelId: '1/4 Tangki', labelEn: '1/4 Tank', watermarkLabel: '1/4' },
  { value: 'HALF', short: '1/2', labelId: '1/2 Tangki', labelEn: '1/2 Tank', watermarkLabel: '1/2' },
  { value: 'THREE_QUARTERS', short: '3/4', labelId: '3/4 Tangki', labelEn: '3/4 Tank', watermarkLabel: '3/4' },
  { value: 'FULL', short: 'F', labelId: 'Penuh (F)', labelEn: 'Full (F)', watermarkLabel: 'Full (F)' },
];

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

export function getFuelLevelWatermarkLabel(level: FuelLevelValue | string): string {
  const found = FUEL_LEVEL_OPTIONS.find((item) => item.value === level);
  return found ? found.watermarkLabel : String(level);
}

export function getFuelLevelDisplayLabel(
  level: FuelLevelValue | string | null | undefined,
  locale: 'id' | 'en'
): string {
  if (!level) return '—';
  const found = FUEL_LEVEL_OPTIONS.find((item) => item.value === level);
  if (!found) return String(level);
  return locale === 'id' ? found.labelId : found.labelEn;
}

/**
 * Formats a Date into deterministic `DD MMM YYYY HH:mm:ss WIB` (UTC+7).
 */
export function formatWibWatermarkTimestamp(date: Date): string {
  const safeDate = Number.isNaN(date.getTime()) ? new Date() : date;
  const wib = new Date(safeDate.getTime() + 7 * 60 * 60 * 1000);
  const dd = String(wib.getUTCDate()).padStart(2, '0');
  const mmm = MONTH_ABBR[wib.getUTCMonth()];
  const yyyy = wib.getUTCFullYear();
  const hh = String(wib.getUTCHours()).padStart(2, '0');
  const mm = String(wib.getUTCMinutes()).padStart(2, '0');
  const ss = String(wib.getUTCSeconds()).padStart(2, '0');
  return `${dd} ${mmm} ${yyyy} ${hh}:${mm}:${ss} WIB`;
}

/**
 * Builds the 3 monospace watermark lines required for audit compliance.
 */
export function buildWatermarkLines(meta: WatermarkMetadata): [string, string, string] {
  const phaseLabel = meta.phase === 'POST_TRIP' ? 'POST-TRIP' : 'PRE-TRIP';
  const timeStr = formatWibWatermarkTimestamp(meta.capturedAt);
  const line1 = `KCIC FLEET • ${phaseLabel} | ${timeStr}`;

  const bookingCode = meta.bookingCode?.trim() || 'AD-HOC';
  const plateNumber = meta.plateNumber.trim() || '-';
  const driverName = meta.driverName.trim() || 'Driver';
  const line2 = `${bookingCode} • ${plateNumber} • Driver: ${driverName}`;

  const hasValidGps =
    typeof meta.lat === 'number' &&
    Number.isFinite(meta.lat) &&
    typeof meta.lng === 'number' &&
    Number.isFinite(meta.lng);

  const gpsText = hasValidGps
    ? `GPS: ${meta.lat!.toFixed(5)}, ${meta.lng!.toFixed(5)}${
        typeof meta.accuracyM === 'number' && Number.isFinite(meta.accuracyM)
          ? ` (±${Math.round(meta.accuracyM)}m)`
          : ''
      }`
    : 'GPS: Unavailable';

  const odoStr = Number.isFinite(meta.odometerKm) ? String(Math.round(meta.odometerKm)) : '0';
  const fuelStr = meta.fuelLevel ? getFuelLevelWatermarkLabel(meta.fuelLevel) : null;
  const line3 = `${gpsText} • ODO: ${odoStr} km${fuelStr ? ` | BBM: ${fuelStr}` : ''}`;

  return [line1, line2, line3];
}

/**
 * Scales the captured video/image frame to max 1280px width and permanently
 * burns the KCIC audit watermark bar and top-right verification stamp onto Canvas.
 */
export function burnWatermarkToCanvas(
  sourceCanvas: HTMLCanvasElement,
  meta: WatermarkMetadata,
  maxWidth = 1280
): HTMLCanvasElement {
  const srcWidth = Math.max(1, sourceCanvas.width);
  const srcHeight = Math.max(1, sourceCanvas.height);
  const scale = srcWidth > maxWidth ? maxWidth / srcWidth : 1;
  const width = Math.max(320, Math.round(srcWidth * scale));
  const height = Math.max(240, Math.round(srcHeight * scale));

  const output = document.createElement('canvas');
  output.width = width;
  output.height = height;

  const ctx = output.getContext('2d');
  if (!ctx) {
    throw new Error('Canvas 2D context unavailable');
  }

  // 1. Draw uncropped vehicle meter image (keeps center 100% clear)
  ctx.drawImage(sourceCanvas, 0, 0, width, height);

  // 2. Subtle top-right verification stamp (opacity 0.14)
  const stampFontSize = Math.max(12, Math.round(width * 0.017));
  ctx.save();
  ctx.globalAlpha = 0.14;
  ctx.fillStyle = '#FFFFFF';
  ctx.font = `700 ${stampFontSize}px "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace`;
  ctx.textAlign = 'right';
  ctx.textBaseline = 'top';
  ctx.fillText('KCIC FLEET VERIFIED', width - Math.round(width * 0.02), Math.round(width * 0.018));
  ctx.restore();

  // 3. Bottom semi-transparent dark bar + KCIC crimson left accent stripe
  const lines = buildWatermarkLines(meta);
  const fontSize = Math.max(11, Math.min(20, Math.round(width * 0.0185)));
  const lineHeight = Math.round(fontSize * 1.42);
  const paddingY = Math.max(10, Math.round(fontSize * 0.72));
  const barHeight = paddingY * 2 + lineHeight * 3;
  const barTop = height - barHeight;
  const accentWidth = Math.max(5, Math.round(width * 0.006));
  const textLeft = accentWidth + Math.max(12, Math.round(width * 0.016));

  ctx.fillStyle = 'rgba(15, 23, 42, 0.80)';
  ctx.fillRect(0, barTop, width, barHeight);

  ctx.fillStyle = '#991B1B';
  ctx.fillRect(0, barTop, accentWidth, barHeight);

  ctx.fillStyle = '#FFFFFF';
  ctx.font = `600 ${fontSize}px "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';

  const maxTextWidth = Math.max(100, width - textLeft - 14);
  lines.forEach((line, index) => {
    ctx.fillText(line, textLeft, barTop + paddingY + index * lineHeight, maxTextWidth);
  });

  return output;
}

export async function canvasToJpegBlob(
  canvas: HTMLCanvasElement,
  quality = 0.82
): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          reject(new Error('Failed to encode watermarked JPEG image'));
          return;
        }
        resolve(blob);
      },
      'image/jpeg',
      quality
    );
  });
}
