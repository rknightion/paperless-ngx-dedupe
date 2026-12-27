import { describe, expect, it } from 'vitest';
import { resolveSecondarySelection, selectSecondaryByIndex } from './detail-review-state';

const members = [
  { documentId: 'doc-2', title: 'Second' },
  { documentId: 'doc-3', title: 'Third' },
  { documentId: 'doc-4', title: 'Fourth' },
];

describe('detail review secondary selection state', () => {
  it('defaults to the first secondary when no document ID is selected (group reset)', () => {
    expect(resolveSecondarySelection(members, null, 0)).toEqual({
      index: 0,
      documentId: 'doc-2',
      member: members[0],
    });
  });

  it('tracks selection by document ID even when member indices shift after primary promotion', () => {
    const selected = selectSecondaryByIndex(members, 1);
    expect(selected).toEqual({ index: 1, documentId: 'doc-3' });

    // Suppose doc-4 was promoted to primary and old primary doc-1 joined secondaries before doc-3
    const reordered = [
      { documentId: 'doc-1', title: 'First' },
      { documentId: 'doc-2', title: 'Second' },
      { documentId: 'doc-3', title: 'Third' },
    ];
    expect(resolveSecondarySelection(reordered, selected.documentId, selected.index)).toEqual({
      index: 2,
      documentId: 'doc-3',
      member: reordered[2],
    });
  });

  it('clamps to an adjacent secondary when the selected document is removed or promoted', () => {
    // Removing the last selected item (index 2 of 3) clamps to index 1
    const afterLastRemoved = members.slice(0, 2);
    expect(resolveSecondarySelection(afterLastRemoved, 'doc-4', 2)).toEqual({
      index: 1,
      documentId: 'doc-3',
      member: afterLastRemoved[1],
    });

    // Removing a middle item (index 1 of 3) keeps index 1 on the next item
    const afterMiddleRemoved = [members[0], members[2]];
    expect(resolveSecondarySelection(afterMiddleRemoved, 'doc-3', 1)).toEqual({
      index: 1,
      documentId: 'doc-4',
      member: members[2],
    });
  });

  it('handles empty secondary lists and clamps out-of-range manual selections', () => {
    expect(resolveSecondarySelection([], 'doc-2', 1)).toEqual({
      index: 0,
      documentId: null,
      member: undefined,
    });
    expect(selectSecondaryByIndex(members, 99)).toEqual({
      index: 2,
      documentId: 'doc-4',
    });
    expect(selectSecondaryByIndex(members, -3)).toEqual({
      index: 0,
      documentId: 'doc-2',
    });
    expect(selectSecondaryByIndex([], 0)).toEqual({
      index: 0,
      documentId: null,
    });
  });
});
