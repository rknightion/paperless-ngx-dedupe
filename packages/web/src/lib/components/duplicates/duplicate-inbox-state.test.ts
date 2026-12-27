import { describe, expect, it } from 'vitest';
import {
  isDuplicateGroupSelectable,
  pruneSelectedGroupIds,
  resolveBatchStatusFeedback,
} from './duplicate-inbox-state';

describe('isDuplicateGroupSelectable', () => {
  it('excludes deleted groups and allows non-deleted statuses', () => {
    expect(isDuplicateGroupSelectable({ status: 'pending' })).toBe(true);
    expect(isDuplicateGroupSelectable({ status: 'ignored' })).toBe(true);
    expect(isDuplicateGroupSelectable({ status: 'false_positive' })).toBe(true);
    expect(isDuplicateGroupSelectable({ status: 'deleted' })).toBe(false);
  });
});

describe('pruneSelectedGroupIds', () => {
  it('preserves eligible groups and prunes deleted or missing IDs', () => {
    const selected = new Set(['g-deleted', 'g-pending', 'g-ignored', 'g-missing']);
    const groups = [
      { id: 'g-deleted', status: 'deleted' },
      { id: 'g-pending', status: 'pending' },
      { id: 'g-ignored', status: 'ignored' },
    ];

    expect([...pruneSelectedGroupIds(selected, groups)]).toEqual(['g-pending', 'g-ignored']);
  });

  it('returns an empty set when nothing is selected or no eligible groups remain', () => {
    expect([...pruneSelectedGroupIds(new Set(), [{ id: 'g-1', status: 'pending' }])]).toEqual([]);
    expect([
      ...pruneSelectedGroupIds(new Set(['g-1']), [{ id: 'g-1', status: 'deleted' }]),
    ]).toEqual([]);
  });
});

describe('resolveBatchStatusFeedback', () => {
  it('warns when 0 groups are updated', () => {
    expect(resolveBatchStatusFeedback(0, 2)).toEqual({
      type: 'warning',
      message:
        'No groups were updated (0 of 2 selected groups; skipped groups may already be deleted or missing).',
    });
  });

  it('warns with updated and skipped counts when fewer than requested are updated', () => {
    expect(resolveBatchStatusFeedback(1, 3)).toEqual({
      type: 'warning',
      message: 'Updated 1 of 3 selected groups (2 skipped because already deleted or missing).',
    });
  });

  it('returns success when all requested groups are updated', () => {
    expect(resolveBatchStatusFeedback(1, 1)).toEqual({
      type: 'success',
      message: 'Updated 1 group.',
    });
    expect(resolveBatchStatusFeedback(2, 2)).toEqual({
      type: 'success',
      message: 'Updated 2 groups.',
    });
  });
});
