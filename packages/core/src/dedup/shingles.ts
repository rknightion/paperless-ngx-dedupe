/**
 * FNV-1a 32-bit hash and word n-gram shingle generation.
 */

import { tokenizeWords } from '../text/words.js';

const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

export function fnv1a32(str: string): number {
  let hash = FNV_OFFSET_BASIS;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, FNV_PRIME) >>> 0;
  }
  return hash >>> 0;
}

function normalizeWordText(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\s]+/gu, ' ');
}

/** Preserve whitespace tokenisation for fuzzy scoring. */
export function normalizedWords(text: string): string[] {
  return normalizeWordText(text)
    .split(/\s+/)
    .filter((w) => w.length > 0);
}

export function textToShingles(text: string, ngramSize = 3, minWords = 20): Set<number> | null {
  const words = tokenizeWords(normalizeWordText(text));
  if (words.length < minWords) {
    return null;
  }

  const limit = words.length - ngramSize + 1;
  // Too short for one n-gram: an empty set would give every such document the same signature.
  if (limit <= 0) {
    return null;
  }

  const shingles = new Set<number>();
  for (let i = 0; i < limit; i++) {
    const ngram = words.slice(i, i + ngramSize).join(' ');
    shingles.add(fnv1a32(ngram));
  }
  return shingles;
}
