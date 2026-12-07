export const KCIC_DEPARTMENTS = [
  'Human Capital',
  'Finance & Accounting',
  'IT & Digital',
  'Operation & Maintenance',
  'General Affair',
  'Commercial',
  'Corporate Secretary',
  'Procurement & Legal',
  'Safety, Security & Quality',
] as const;

export function normalizeDepartmentName(value?: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim().replace(/\s+/g, ' ');
  return trimmed.length > 0 ? trimmed : null;
}
