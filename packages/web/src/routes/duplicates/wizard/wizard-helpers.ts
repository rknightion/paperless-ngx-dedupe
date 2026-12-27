import { type DuplicateGroupMember } from '@paperless-dedupe/core';

export interface ExcludedGroupEntry {
  memberCount: number;
  confidenceScore: number;
}

export interface WizardGroupSummary {
  id: string;
  primaryDocumentTitle: string | null;
  primaryPaperlessId: number | null;
  primaryThumbnailUrl?: string | null;
  confidenceScore: number;
  memberCount: number;
  jaccardSimilarity: number | null;
  fuzzyTextRatio: number | null;
  discriminativeScore: number | null;
}

export interface ExclusionReconciliationResult {
  keptIds: string[];
  removedIds: string[];
  notice: string | null;
  pendingHint: string | null;
}

export function extractApiErrorMessage(payload: unknown, fallback: string): string {
  if (typeof payload === 'object' && payload !== null && 'error' in payload) {
    const err = (payload as { error?: unknown }).error;
    if (typeof err === 'object' && err !== null && 'message' in err) {
      const msg = (err as { message?: unknown }).message;
      if (typeof msg === 'string' && msg.trim().length > 0) {
        return msg.trim();
      }
    }
  }
  return fallback;
}

export function reconcileExcludedGroupsForThreshold(
  excluded: ReadonlyMap<string, ExcludedGroupEntry>,
  thresholdPercent: number,
): ExclusionReconciliationResult {
  if (excluded.size === 0) {
    return { keptIds: [], removedIds: [], notice: null, pendingHint: null };
  }
  const minConfidence = thresholdPercent / 100;
  const keptIds: string[] = [];
  const removedIds: string[] = [];
  for (const [id, entry] of excluded.entries()) {
    if (entry.confidenceScore >= minConfidence) {
      keptIds.push(id);
    } else {
      removedIds.push(id);
    }
  }

  const plural = (n: number) => (n === 1 ? 'group' : 'groups');
  let notice: string | null = null;
  let pendingHint: string | null = null;
  if (keptIds.length > 0 && removedIds.length > 0) {
    notice = `Threshold changed to ${thresholdPercent}%: kept ${keptIds.length} excluded ${plural(keptIds.length)} still matching and removed ${removedIds.length} below the threshold.`;
    pendingHint = `Continuing at ${thresholdPercent}% will keep ${keptIds.length} excluded ${plural(keptIds.length)} and remove ${removedIds.length} below the threshold.`;
  } else if (keptIds.length > 0) {
    notice = `Threshold changed to ${thresholdPercent}%: kept ${keptIds.length} excluded ${plural(keptIds.length)} still matching.`;
    pendingHint = `Continuing at ${thresholdPercent}% will keep ${keptIds.length} excluded ${plural(keptIds.length)}.`;
  } else if (removedIds.length > 0) {
    notice = `Threshold changed to ${thresholdPercent}%: removed ${removedIds.length} excluded ${plural(removedIds.length)} below the threshold.`;
    pendingHint = `Continuing at ${thresholdPercent}% will remove ${removedIds.length} excluded ${plural(removedIds.length)} below the threshold.`;
  }

  return { keptIds, removedIds, notice, pendingHint };
}

export type WizardMatchCountResult =
  { ok: true; total: number; totalMemberCount: number | null } | { ok: false; error: string };

export async function fetchWizardMatchCount(
  fetchFn: typeof fetch,
  thresholdPercent: number,
): Promise<WizardMatchCountResult> {
  try {
    const res = await fetchFn(
      `/api/v1/duplicates?minConfidence=${thresholdPercent / 100}&status=pending&limit=1`,
    );
    const json = await res.json().catch(() => null);
    if (!res.ok) {
      return {
        ok: false,
        error: extractApiErrorMessage(json, `Failed to load matching groups (HTTP ${res.status}).`),
      };
    }
    return {
      ok: true,
      total: typeof json?.meta?.total === 'number' ? json.meta.total : 0,
      totalMemberCount:
        typeof json?.meta?.totalMemberCount === 'number' ? json.meta.totalMemberCount : null,
    };
  } catch {
    return {
      ok: false,
      error: 'Failed to load matching groups. Check your connection and try again.',
    };
  }
}

export type WizardGroupsResult =
  | {
      ok: true;
      groups: WizardGroupSummary[];
      total: number;
      totalMemberCount: number | null;
    }
  | { ok: false; error: string };

export async function fetchWizardGroups(
  fetchFn: typeof fetch,
  params: {
    thresholdPercent: number;
    offset: number;
    sortBy: 'confidence' | 'created_at' | 'member_count';
    sortOrder: 'asc' | 'desc';
  },
): Promise<WizardGroupsResult> {
  try {
    const res = await fetchFn(
      `/api/v1/duplicates?minConfidence=${params.thresholdPercent / 100}&status=pending&limit=10&offset=${params.offset}&sortBy=${params.sortBy}&sortOrder=${params.sortOrder}&includeMedia=true`,
    );
    const json = await res.json().catch(() => null);
    if (!res.ok) {
      return {
        ok: false,
        error: extractApiErrorMessage(
          json,
          `Failed to load duplicate groups (HTTP ${res.status}).`,
        ),
      };
    }
    return {
      ok: true,
      groups: Array.isArray(json?.data) ? (json.data as WizardGroupSummary[]) : [],
      total: typeof json?.meta?.total === 'number' ? json.meta.total : 0,
      totalMemberCount:
        typeof json?.meta?.totalMemberCount === 'number' ? json.meta.totalMemberCount : null,
    };
  } catch {
    return {
      ok: false,
      error: 'Failed to load duplicate groups. Check your connection and try again.',
    };
  }
}

export type WizardGroupMembersResult =
  | { id: string; ok: true; members: DuplicateGroupMember[] }
  | { id: string; ok: false; error: string };

export async function fetchWizardGroupMembers(
  fetchFn: typeof fetch,
  groupId: string,
): Promise<WizardGroupMembersResult> {
  try {
    const res = await fetchFn(`/api/v1/duplicates/${groupId}?light=true`);
    const json = await res.json().catch(() => null);
    if (!res.ok) {
      return {
        id: groupId,
        ok: false,
        error: extractApiErrorMessage(json, `Failed to load group details (HTTP ${res.status}).`),
      };
    }
    if (!Array.isArray(json?.data?.members)) {
      return {
        id: groupId,
        ok: false,
        error: 'Failed to load group details: invalid response.',
      };
    }
    return {
      id: groupId,
      ok: true,
      members: json.data.members as DuplicateGroupMember[],
    };
  } catch {
    return {
      id: groupId,
      ok: false,
      error: 'Failed to load group details. Check your connection and try again.',
    };
  }
}
