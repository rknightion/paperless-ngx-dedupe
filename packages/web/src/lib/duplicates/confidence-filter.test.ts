import { describe, expect, it } from 'vitest';
import { duplicateInboxQuerySchema } from '@paperless-dedupe/core';
import {
  buildConfidenceFilterUpdates,
  formatConfidencePercentInput,
  normalizeConfidencePercentInput,
} from './confidence-filter';

describe('confidence filter helpers', () => {
  it('formats normalized URL confidence values as percentage strings', () => {
    expect(formatConfidencePercentInput(null)).toBe('');
    expect(formatConfidencePercentInput('')).toBe('');
    expect(formatConfidencePercentInput('   ')).toBe('');
    expect(formatConfidencePercentInput('not-a-number')).toBe('');
    expect(formatConfidencePercentInput('Infinity')).toBe('');
    expect(formatConfidencePercentInput('0')).toBe('0');
    expect(formatConfidencePercentInput('0.98')).toBe('98');
    expect(formatConfidencePercentInput('1')).toBe('100');
    expect(formatConfidencePercentInput('80.81')).toBe('100');
    expect(formatConfidencePercentInput('-0.2')).toBe('0');
  });

  it('clamps out-of-range percentage inputs to [0, 100] before scaling to [0, 1]', () => {
    expect(normalizeConfidencePercentInput('8081')).toEqual({
      paramValue: '1',
      displayValue: '100',
      numericParam: 1,
    });
    expect(normalizeConfidencePercentInput('150')).toEqual({
      paramValue: '1',
      displayValue: '100',
      numericParam: 1,
    });
    expect(normalizeConfidencePercentInput('-25')).toEqual({
      paramValue: '0',
      displayValue: '0',
      numericParam: 0,
    });
    expect(normalizeConfidencePercentInput('98')).toEqual({
      paramValue: '0.98',
      displayValue: '98',
      numericParam: 0.98,
    });
    expect(normalizeConfidencePercentInput('87.5')).toEqual({
      paramValue: '0.875',
      displayValue: '87.5',
      numericParam: 0.875,
    });
    expect(normalizeConfidencePercentInput('')).toEqual({
      paramValue: '',
      displayValue: '',
      numericParam: undefined,
    });
    expect(normalizeConfidencePercentInput('abc')).toEqual({
      paramValue: '',
      displayValue: '',
      numericParam: undefined,
    });
    expect(normalizeConfidencePercentInput('Infinity')).toEqual({
      paramValue: '',
      displayValue: '',
      numericParam: undefined,
    });
  });

  it('clears conflicting sibling bound when minConfidence exceeds maxConfidence', () => {
    const currentWithMax = new URLSearchParams('queue=pending&maxConfidence=0.5');
    expect(buildConfidenceFilterUpdates('minConfidence', '8081', currentWithMax)).toEqual({
      updates: { minConfidence: '1', maxConfidence: '' },
      displayValue: '100',
    });

    const currentWithMin = new URLSearchParams('queue=pending&minConfidence=0.8');
    expect(buildConfidenceFilterUpdates('maxConfidence', '-10', currentWithMin)).toEqual({
      updates: { maxConfidence: '0', minConfidence: '' },
      displayValue: '0',
    });
  });

  it('keeps compatible sibling bounds and satisfies duplicateInboxQuerySchema', () => {
    const currentWithMax = new URLSearchParams('queue=pending&maxConfidence=0.8');
    const result = buildConfidenceFilterUpdates('minConfidence', '80', currentWithMax);
    expect(result).toEqual({
      updates: { minConfidence: '0.8' },
      displayValue: '80',
    });

    const merged = new URLSearchParams(currentWithMax);
    for (const [key, value] of Object.entries(result.updates)) {
      if (value) merged.set(key, value);
      else merged.delete(key);
    }
    expect(duplicateInboxQuerySchema.safeParse(Object.fromEntries(merged)).success).toBe(true);
  });
});
