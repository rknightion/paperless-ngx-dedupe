import { describe, it, expect } from 'vitest';
import { normalizeText } from '../normalize.js';

describe('normalizeText', () => {
  it('should lowercase text', () => {
    const result = normalizeText('Hello WORLD');
    expect(result.normalizedText).toBe('hello world');
  });

  it('should collapse whitespace', () => {
    const result = normalizeText('hello   world\n\nfoo\tbar');
    expect(result.normalizedText).toBe('hello world foo bar');
  });

  it('should trim whitespace', () => {
    const result = normalizeText('  hello world  ');
    expect(result.normalizedText).toBe('hello world');
  });

  it('should handle empty string', () => {
    const result = normalizeText('');
    expect(result.normalizedText).toBe('');
    expect(result.wordCount).toBe(0);
  });

  it('should handle whitespace-only string', () => {
    const result = normalizeText('   \n\t  ');
    expect(result.normalizedText).toBe('');
    expect(result.wordCount).toBe(0);
  });

  it('should count words correctly', () => {
    const result = normalizeText('one two three four five');
    expect(result.wordCount).toBe(5);
  });

  it('should produce deterministic content hash', () => {
    const r1 = normalizeText('hello world');
    const r2 = normalizeText('hello world');
    expect(r1.contentHash).toBe(r2.contentHash);
  });

  it('should produce different hash for different text', () => {
    const r1 = normalizeText('hello world');
    const r2 = normalizeText('goodbye world');
    expect(r1.contentHash).not.toBe(r2.contentHash);
  });

  it('should produce a hex SHA-256 hash (64 characters)', () => {
    const result = normalizeText('test');
    expect(result.contentHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('should handle unicode', () => {
    const result = normalizeText('ÜBER Straße CAFÉ');
    expect(result.normalizedText).toBe('über straße café');
  });

  it('should apply NFKC normalization for PDF ligatures and NFC/NFD diacritics', () => {
    const ligaturePdf = normalizeText('Of\uFB01ce \uFB02ow \uFB00ect \uFB03cient \uFB04e Café');
    const asciiPlain = normalizeText('Office flow ffect fficient ffle Cafe\u0301');

    expect(ligaturePdf.normalizedText).toBe('office flow ffect fficient ffle café');
    expect(asciiPlain.normalizedText).toBe(ligaturePdf.normalizedText);
    expect(asciiPlain.contentHash).toBe(ligaturePdf.contentHash);
  });

  it('should rejoin alphabetic line-wrap hyphens while preserving numeric and inline hyphens', () => {
    const ocrWrapped = normalizeText(
      'Con-\nfidential docu-\r\nment pro\u2010\ncess in\u00AD\nvoice con\u00ADtract a-\nb-\nc',
    );
    expect(ocrWrapped.normalizedText).toBe('confidential document process invoice contract abc');

    const preservedHyphens = normalizeText(
      'Self-service invoice 2025-01-01 batch 12-34 wrapped 2025-\n01-01 and 12-\n34',
    );
    expect(preservedHyphens.normalizedText).toBe(
      'self-service invoice 2025-01-01 batch 12-34 wrapped 2025- 01-01 and 12- 34',
    );
  });
});
