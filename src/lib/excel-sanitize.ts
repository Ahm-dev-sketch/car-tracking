/**
 * Sanitizes string values before writing into Excel cells so user-controlled
 * inputs starting with formula characters cannot execute in spreadsheet apps.
 */
export function sanitizeExcelCell(value: string | null | undefined, fallback = '-'): string {
  if (value === null || value === undefined) return fallback;
  const trimmed = String(value);
  if (!trimmed) return fallback;
  // Exact single '-' placeholder is inert and preserved for visual consistency.
  if (trimmed === '-') return '-';
  if (/^[\s\u0000-\u001f]*[=+\-@\t\r]/.test(trimmed)) {
    return `'${trimmed}`;
  }
  return trimmed;
}
