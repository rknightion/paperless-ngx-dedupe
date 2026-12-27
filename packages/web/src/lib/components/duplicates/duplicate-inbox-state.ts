import type { FeedbackTone } from '$lib/job-workflows';

export function isDuplicateGroupSelectable(group: { status: string }): boolean {
  return group.status !== 'deleted';
}

export function pruneSelectedGroupIds(
  selectedIds: ReadonlySet<string>,
  groups: ReadonlyArray<{ id: string; status: string }>,
): Set<string> {
  if (selectedIds.size === 0) return new Set();
  const eligibleIds = new Set(groups.filter(isDuplicateGroupSelectable).map((group) => group.id));
  return new Set([...selectedIds].filter((id) => eligibleIds.has(id)));
}

export function resolveBatchStatusFeedback(
  updated: number,
  requested: number,
): { type: FeedbackTone; message: string } {
  const unit = requested === 1 ? 'group' : 'groups';
  if (updated <= 0) {
    return {
      type: 'warning',
      message: `No groups were updated (0 of ${requested} selected ${unit}; skipped groups may already be deleted or missing).`,
    };
  }
  if (updated < requested) {
    const skipped = requested - updated;
    return {
      type: 'warning',
      message: `Updated ${updated} of ${requested} selected ${unit} (${skipped} skipped because already deleted or missing).`,
    };
  }
  const updatedUnit = updated === 1 ? 'group' : 'groups';
  return {
    type: 'success',
    message: `Updated ${updated} ${updatedUnit}.`,
  };
}
