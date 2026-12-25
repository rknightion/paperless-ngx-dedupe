export type ConfidenceParamKey = 'minConfidence' | 'maxConfidence';

export interface NormalizedConfidencePercent {
  paramValue: string;
  displayValue: string;
  numericParam: number | undefined;
}

/**
 * Formats a normalized `[0, 1]` confidence URL query parameter as a `[0, 100]`
 * percentage string for numeric filter inputs.
 */
export function formatConfidencePercentInput(rawParam: string | null): string {
  if (rawParam === null || rawParam.trim() === '') return '';
  const parsed = Number(rawParam);
  if (!Number.isFinite(parsed)) return '';

  const clamped = Math.min(1, Math.max(0, parsed));
  return String(Number((clamped * 100).toFixed(4)));
}

/**
 * Clamps a user-entered percentage input to `[0, 100]` and scales it to `[0, 1]`
 * for URL query parameters. Empty or non-finite inputs clear the filter.
 */
export function normalizeConfidencePercentInput(rawInput: string): NormalizedConfidencePercent {
  const trimmed = rawInput.trim();
  if (trimmed === '') {
    return { paramValue: '', displayValue: '', numericParam: undefined };
  }

  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    return { paramValue: '', displayValue: '', numericParam: undefined };
  }

  const clampedPercent = Math.min(100, Math.max(0, parsed));
  const numericParam = Number((clampedPercent / 100).toFixed(6));

  return {
    paramValue: String(numericParam),
    displayValue: String(clampedPercent),
    numericParam,
  };
}

/**
 * Builds URL parameter updates for min/max confidence inputs, clamping values to
 * `[0, 1]` and clearing any conflicting sibling bound when `min > max`.
 */
export function buildConfidenceFilterUpdates(
  keyName: ConfidenceParamKey,
  rawInput: string,
  currentParams: Pick<URLSearchParams, 'get'>,
): { updates: Record<string, string>; displayValue: string } {
  const { paramValue, displayValue, numericParam } = normalizeConfidencePercentInput(rawInput);
  if (numericParam === undefined) {
    return { updates: { [keyName]: '' }, displayValue };
  }

  const updates: Record<string, string> = { [keyName]: paramValue };
  const otherKey: ConfidenceParamKey =
    keyName === 'minConfidence' ? 'maxConfidence' : 'minConfidence';
  const otherRaw = currentParams.get(otherKey);
  const otherNum = otherRaw !== null && otherRaw.trim() !== '' ? Number(otherRaw) : NaN;

  if (Number.isFinite(otherNum) && otherNum >= 0 && otherNum <= 1) {
    if (
      (keyName === 'minConfidence' && numericParam > otherNum) ||
      (keyName === 'maxConfidence' && numericParam < otherNum)
    ) {
      updates[otherKey] = '';
    }
  }

  return { updates, displayValue };
}
