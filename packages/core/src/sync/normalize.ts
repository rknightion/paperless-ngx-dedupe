import { createHash } from 'node:crypto';

export const NORMALIZATION_VERSION = 2;

export interface NormalizedResult {
  normalizedText: string;
  wordCount: number;
  contentHash: string;
}

export function normalizeText(text: string): NormalizedResult {
  // NFKC -> rejoin alphabetic line-wrap hyphens -> strip soft hyphens -> lowercase -> collapse whitespace -> trim
  const normalizedText = text
    .normalize('NFKC')
    .replace(/(?<=[\p{L}\p{M}])[-\u2010\u00AD][ \t]*\r?\n[ \t]*(?=\p{L})/gu, '')
    .replace(/\u00AD/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

  // Word count: split on spaces, filter empty
  const wordCount = normalizedText === '' ? 0 : normalizedText.split(' ').length;

  // SHA-256 content hash
  const contentHash = createHash('sha256').update(normalizedText).digest('hex');

  return { normalizedText, wordCount, contentHash };
}
