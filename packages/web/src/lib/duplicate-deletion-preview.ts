import type { DuplicateDeletionPlanPreview } from '@paperless-dedupe/core';

export type DuplicateDeletionPreviewGroup = DuplicateDeletionPlanPreview['groups'][number];
export type DuplicateDeletionPreviewDocument =
  DuplicateDeletionPreviewGroup['nonPrimaryDocuments'][number];

export interface DuplicateDeletionPreview {
  planToken: string;
  expiresAt: string;
  groupCount: number;
  documentCount: number;
  groups: DuplicateDeletionPreviewGroup[];
}

export const DELETION_PREVIEW_PAGE_SIZE = 20;
/** Largest 32-bit signed delay safe for setTimeout (~24.8 days). */
export const MAX_EXPIRY_TIMER_MS = 2_147_483_647;

export function formatPreviewDate(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) return trimmed.slice(0, 10);
  const parsed = new Date(trimmed);
  if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 10);
  return trimmed;
}

export function getDeletionPreviewRemainingMs(
  expiresAt: string,
  nowMs: number = Date.now(),
): number | null {
  const parsed = Date.parse(expiresAt);
  if (!Number.isFinite(parsed)) return null;
  return parsed - nowMs;
}

export function isDeletionPreviewExpired(expiresAt: string, nowMs: number = Date.now()): boolean {
  const remaining = getDeletionPreviewRemainingMs(expiresAt, nowMs);
  return remaining !== null && remaining <= 0;
}

export interface PlanConflictDetails {
  code?: string | null;
  message?: string | null;
  retryable?: boolean | null;
}

export function isRetryableJobConflict(
  status: number,
  error?: PlanConflictDetails | null,
): boolean {
  return status === 409 && (error?.code === 'JOB_ALREADY_RUNNING' || error?.retryable === true);
}

export function formatRetryableJobConflictMessage(errorMessage?: string | null): string {
  const trimmed = errorMessage?.trim();
  if (trimmed && trimmed !== 'Conflict' && trimmed !== 'The operation is already running') {
    return trimmed;
  }
  return 'Another batch or restore job is already running. Your reviewed preview is still valid — wait for it to finish, then retry.';
}

export function formatPlanConflictMessage(status: number, errorMessage?: string | null): string {
  const trimmed = errorMessage?.trim();
  if (trimmed && trimmed !== 'Conflict') return trimmed;
  if (status === 409) {
    return 'This reviewed plan expired or conflicts with current data. Refresh the preview before deleting.';
  }
  return 'Unable to start the reviewed deletion. Review the selection again.';
}

/** Build one reviewed plan using requests below the default adapter body limit. */
export async function createDeletionPreview(
  groupIds: string[],
  options: { mergeMetadata?: boolean; signal?: AbortSignal } = {},
): Promise<DuplicateDeletionPreview> {
  let preview: DuplicateDeletionPreview | undefined;
  for (let start = 0; start < groupIds.length; start += 10_000) {
    const response = await fetch('/api/v1/batch/delete-non-primary/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        groupIds: groupIds.slice(start, start + 10_000),
        ...(preview ? { planToken: preview.planToken } : {}),
        ...(options.mergeMetadata ? { mergeMetadata: true } : {}),
      }),
      signal: options.signal,
    });
    const body = await response.json();
    if (!response.ok) {
      throw new Error(
        body.error?.message ?? 'Unable to create the reviewed deletion preview. Try again.',
      );
    }
    preview = body.data;
  }
  if (!preview) throw new Error('Select at least one duplicate group to review.');
  return preview;
}
