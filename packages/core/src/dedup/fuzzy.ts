/**
 * Fuzzy text matching using token-sort Levenshtein ratio.
 */

import { distance } from 'fastest-levenshtein';
import { normalizedWords } from './shingles.js';

export function sampleText(text: string, maxChars = 5000): string {
  return text.slice(0, maxChars);
}

/** Prepare a sampled text once for comparison with other candidates. */
export function sortFuzzyTokens(text: string): string {
  return normalizedWords(text).sort().join(' ');
}

export function tokenSortRatio(text1: string, text2: string): number {
  return tokenSortRatioSorted(sortFuzzyTokens(text1), sortFuzzyTokens(text2));
}

export function tokenSortRatioSorted(sorted1: string, sorted2: string): number {
  if (sorted1.length === 0 && sorted2.length === 0) {
    return 1.0;
  }
  if (sorted1.length === 0 || sorted2.length === 0) {
    return 0.0;
  }

  const maxLen = Math.max(sorted1.length, sorted2.length);
  return 1 - distance(sorted1, sorted2) / maxLen;
}
