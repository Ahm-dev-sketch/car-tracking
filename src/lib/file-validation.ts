export type DetectedFileKind = 'pdf' | 'jpeg' | 'png' | 'webp' | null;

/**
 * Inspects actual file header magic bytes rather than trusting browser-supplied MIME types.
 */
export function detectBufferFileType(buffer: Buffer): DetectedFileKind {
  if (!buffer || buffer.length < 4) return null;

  // PDF: "%PDF" (standard documents use "%PDF-", compact test payloads may use 4-byte "%PDF")
  if (
    buffer.length >= 4 &&
    buffer[0] === 0x25 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x44 &&
    buffer[3] === 0x46
  ) {
    return 'pdf';
  }

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'jpeg';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'png';
  }

  // WebP: "RIFF" + 4 bytes + "WEBP"
  if (
    buffer.length >= 12 &&
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return 'webp';
  }

  return null;
}

const MIME_TO_KIND: Record<string, DetectedFileKind> = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpeg',
  'image/jpg': 'jpeg',
  'image/png': 'png',
  'image/webp': 'webp',
};

const EXT_TO_KIND: Record<string, DetectedFileKind> = {
  '.pdf': 'pdf',
  '.jpg': 'jpeg',
  '.jpeg': 'jpeg',
  '.png': 'png',
  '.webp': 'webp',
};

export function matchesDeclaredTypeAndMagic(
  buffer: Buffer,
  mimeType: string,
  extWithDot: string,
  allowedKinds: ReadonlyArray<Exclude<DetectedFileKind, null>>
): DetectedFileKind {
  const detected = detectBufferFileType(buffer);
  if (!detected || !allowedKinds.includes(detected)) {
    return null;
  }

  const normalizedMime = mimeType.toLowerCase().trim();
  const normalizedExt = extWithDot.toLowerCase().trim();

  if (normalizedMime) {
    const mimeKind = MIME_TO_KIND[normalizedMime];
    if (!mimeKind || mimeKind !== detected) return null;
  }

  if (normalizedExt) {
    const extKind = EXT_TO_KIND[normalizedExt];
    if (!extKind || extKind !== detected) return null;
  }

  return detected;
}

const SAFE_EVIDENCE_REF_RE =
  /^(?:\/uploads\/trip-evidence\/)?(booking-[a-zA-Z0-9_-]+|trip-[a-zA-Z0-9_-]+|user-[a-zA-Z0-9_-]+)\/[a-zA-Z0-9._-]+\.(?:jpg|jpeg|png|webp)$/i;

const SAFE_LEGACY_LOCAL_EVIDENCE_RE =
  /^\/uploads\/trip-evidence\/[a-zA-Z0-9._-]+\.(?:jpg|jpeg|png|webp)$/i;

/**
 * Validates that a trip evidence reference is a safe relative object key (never an external http/https URL
 * or path traversal) and belongs to the expected booking, trip, or driver user scope.
 */
export function isValidScopedEvidenceRef(
  ref: string | null | undefined,
  scope?: { bookingId?: string | null; tripId?: string | null; driverUserId?: string | null }
): boolean {
  if (!ref || typeof ref !== 'string') return false;
  const trimmed = ref.trim();
  if (
    trimmed.includes('..') ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    trimmed.includes('\\') ||
    /^https?:\/\//i.test(trimmed) ||
    trimmed.startsWith('//')
  ) {
    return false;
  }

  if (SAFE_LEGACY_LOCAL_EVIDENCE_RE.test(trimmed)) {
    return true;
  }

  const match = SAFE_EVIDENCE_REF_RE.exec(trimmed);
  if (!match) return false;

  if (!scope) return true;

  const prefixFolder = match[1];
  if (prefixFolder.startsWith('booking-')) {
    return Boolean(
      scope.bookingId &&
        (prefixFolder === `booking-${scope.bookingId}` ||
          (scope.bookingId.startsWith('booking-') && prefixFolder === scope.bookingId))
    );
  }
  if (prefixFolder.startsWith('trip-')) {
    return Boolean(
      scope.tripId &&
        (prefixFolder === `trip-${scope.tripId}` ||
          (scope.tripId.startsWith('trip-') && prefixFolder === scope.tripId))
    );
  }
  if (prefixFolder.startsWith('user-')) {
    return Boolean(
      scope.driverUserId &&
        (prefixFolder === `user-${scope.driverUserId}` ||
          (scope.driverUserId.startsWith('user-') && prefixFolder === scope.driverUserId))
    );
  }
  return false;
}
