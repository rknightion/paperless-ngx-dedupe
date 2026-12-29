const UNSPACED_CJK_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
// Use a fixed locale so the process default cannot change stored word boundaries.
const segmenter = new Intl.Segmenter('ja', { granularity: 'word' });

/** Segment Chinese and Japanese text without changing whitespace tokens in other scripts. */
export function tokenizeWords(text: string): string[] {
  const trimmed = text.trim();
  if (trimmed === '') return [];

  const tokens = trimmed.split(/\s+/);
  if (!UNSPACED_CJK_SCRIPT.test(trimmed)) return tokens;

  const words: string[] = [];
  for (const token of tokens) {
    if (!UNSPACED_CJK_SCRIPT.test(token)) {
      words.push(token);
      continue;
    }
    for (const { segment, isWordLike } of segmenter.segment(token)) {
      if (isWordLike) words.push(segment);
    }
  }
  return words;
}
