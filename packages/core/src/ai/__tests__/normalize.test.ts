import { describe, it, expect } from 'vitest';
import {
  normalizePaperlessDate,
  normalizeSuggestedDate,
  normalizeSuggestedLabel,
  normalizeSuggestedTags,
} from '../normalize.js';

describe('normalizeSuggestedLabel', () => {
  it('returns null for null input', () => {
    expect(normalizeSuggestedLabel(null)).toBeNull();
  });

  it('returns null for undefined input', () => {
    expect(normalizeSuggestedLabel(undefined)).toBeNull();
  });

  it('returns null for empty string', () => {
    expect(normalizeSuggestedLabel('')).toBeNull();
  });

  it('returns null for whitespace-only string', () => {
    expect(normalizeSuggestedLabel('   ')).toBeNull();
  });

  it('returns null for "unknown"', () => {
    expect(normalizeSuggestedLabel('unknown')).toBeNull();
  });

  it('returns null for "Unknown" (case-insensitive)', () => {
    expect(normalizeSuggestedLabel('Unknown')).toBeNull();
  });

  it('returns null for " unknown " with whitespace', () => {
    expect(normalizeSuggestedLabel(' unknown ')).toBeNull();
  });

  it('returns null for "UNKNOWN"', () => {
    expect(normalizeSuggestedLabel('UNKNOWN')).toBeNull();
  });

  it('trims valid strings', () => {
    expect(normalizeSuggestedLabel('  Amazon  ')).toBe('Amazon');
  });

  it('preserves valid strings', () => {
    expect(normalizeSuggestedLabel('Amazon')).toBe('Amazon');
  });
});

describe('normalizeSuggestedTags', () => {
  it('returns empty array for null', () => {
    expect(normalizeSuggestedTags(null)).toEqual([]);
  });

  it('returns empty array for undefined', () => {
    expect(normalizeSuggestedTags(undefined)).toEqual([]);
  });

  it('returns empty array for empty array', () => {
    expect(normalizeSuggestedTags([])).toEqual([]);
  });

  it('filters out empty strings', () => {
    expect(normalizeSuggestedTags(['finance', '', '  '])).toEqual(['finance']);
  });

  it('filters out "unknown" tags (case-insensitive)', () => {
    expect(normalizeSuggestedTags(['finance', 'unknown', 'Unknown', 'UNKNOWN'])).toEqual([
      'finance',
    ]);
  });

  it('trims tag values', () => {
    expect(normalizeSuggestedTags(['  finance  ', ' shopping '])).toEqual(['finance', 'shopping']);
  });

  it('deduplicates tags (case-insensitive)', () => {
    expect(normalizeSuggestedTags(['Finance', 'finance', 'FINANCE'])).toEqual(['Finance']);
  });

  it('preserves valid tags', () => {
    expect(normalizeSuggestedTags(['finance', 'shopping', 'invoices'])).toEqual([
      'finance',
      'shopping',
      'invoices',
    ]);
  });
});

describe('normalizeSuggestedDate', () => {
  it('accepts valid ISO calendar dates including leap days and future dates', () => {
    expect(normalizeSuggestedDate('2024-03-15')).toBe('2024-03-15');
    expect(normalizeSuggestedDate('  2024-02-29  ')).toBe('2024-02-29');
    expect(normalizeSuggestedDate('2000-02-29')).toBe('2000-02-29');
    expect(normalizeSuggestedDate('2035-12-31')).toBe('2035-12-31');
  });

  it.each([
    null,
    undefined,
    '',
    '   ',
    'unknown',
    'Unknown',
    'null',
    '2026-02-29', // non-leap year
    '1900-02-29', // century non-leap year
    '2026-02-30',
    '2026-04-31',
    '2026-13-01',
    '2026-00-10',
    '2026-01-00',
    '0000-01-01',
    '2024-3-5',
    '2024/03/15',
    '10 Jan 2024',
    '2024-03-15T00:00:00Z',
  ])('rejects invalid or non-ISO date value %j as null', (input) => {
    expect(normalizeSuggestedDate(input)).toBeNull();
  });
});

describe('normalizePaperlessDate', () => {
  it('normalizes Paperless v2 timestamps and v3 date-only strings without timezone drift', () => {
    expect(normalizePaperlessDate('2024-03-15')).toBe('2024-03-15');
    expect(normalizePaperlessDate('2024-03-15T00:00:00Z')).toBe('2024-03-15');
    expect(normalizePaperlessDate('2024-03-15T00:00:00+02:00')).toBe('2024-03-15');
    expect(normalizePaperlessDate('2024-02-29T23:59:59-05:00')).toBe('2024-02-29');
  });

  it('returns null for missing or invalid Paperless date strings', () => {
    expect(normalizePaperlessDate(null)).toBeNull();
    expect(normalizePaperlessDate(undefined)).toBeNull();
    expect(normalizePaperlessDate('')).toBeNull();
    expect(normalizePaperlessDate('2026-02-30T00:00:00Z')).toBeNull();
    expect(normalizePaperlessDate('not-a-date')).toBeNull();
  });
});
