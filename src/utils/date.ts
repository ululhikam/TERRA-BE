/**
 * Parse an event date/time value, treating naive ISO-like datetimes without
 * an explicit timezone offset (e.g. "2026-12-15T07:30" from <input type="datetime-local">)
 * as Asia/Jakarta (+07:00) instead of the server's UTC timezone.
 */
export function parseEventDateAssumingWib(value: unknown): Date | null {
  if (!value || value === '-') return null
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value
  }
  const raw = String(value).trim()
  if (!raw) return null
  const hasExplicitTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw)
  const isNaiveDateTime = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(raw)
  const normalized = !hasExplicitTz && isNaiveDateTime
    ? `${raw.replace(' ', 'T')}+07:00`
    : raw
  const parsed = new Date(normalized)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}
