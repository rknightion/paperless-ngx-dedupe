/**
 * Normalize a suggested label (correspondent or document type).
 * Maps null, empty, whitespace-only, and "unknown" variants to null.
 */
export function normalizeSuggestedLabel(value: string | null | undefined): string | null {
  if (value == null) return null;
  const cleaned = value.trim();
  if (!cleaned) return null;
  if (cleaned.toLowerCase() === 'unknown') return null;
  return cleaned;
}

/**
 * Normalize suggested tags.
 * Trims, removes empty/unknown entries, deduplicates (case-insensitive).
 */
export function normalizeSuggestedTags(tags: string[] | null | undefined): string[] {
  if (!tags) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const tag of tags) {
    const cleaned = tag.trim();
    if (!cleaned) continue;
    if (cleaned.toLowerCase() === 'unknown') continue;
    const lower = cleaned.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    result.push(cleaned);
  }
  return result;
}

const STRICT_ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const PAPERLESS_DATE_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/;

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

/**
 * Normalize a model-suggested document creation date.
 * Accepts strict ISO calendar dates (`YYYY-MM-DD`) and rejects invalid calendar dates
 * (e.g., `2026-02-29`, `2026-02-30`, `2026-13-01`), non-ISO formats, and unknown/empty values.
 */
export function normalizeSuggestedDate(value: string | null | undefined): string | null {
  if (value == null) return null;
  const cleaned = value.trim();
  if (!cleaned) return null;
  const lower = cleaned.toLowerCase();
  if (lower === 'unknown' || lower === 'null') return null;

  const match = STRICT_ISO_DATE_RE.exec(cleaned);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!isValidCalendarDate(year, month, day)) return null;

  return `${match[1]}-${match[2]}-${match[3]}`;
}

/**
 * Normalize a Paperless-NGX `created` value to a `YYYY-MM-DD` calendar date.
 * Handles both date-only strings (API v9+/v3) and ISO timestamps (API < v9/v2)
 * without shifting the calendar day across UTC offsets.
 */
export function normalizePaperlessDate(value: string | null | undefined): string | null {
  if (value == null) return null;
  const cleaned = value.trim();
  if (!cleaned) return null;

  const match = PAPERLESS_DATE_PREFIX_RE.exec(cleaned);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!isValidCalendarDate(year, month, day)) return null;

  return `${match[1]}-${match[2]}-${match[3]}`;
}
