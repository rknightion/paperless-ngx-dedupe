import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Core from '@paperless-dedupe/core';

const mocks = vi.hoisted(() => ({
  getSimilarityGraph: vi.fn(),
}));

vi.mock('@paperless-dedupe/core', async (importOriginal) => {
  const actual = await importOriginal<typeof Core>();
  return {
    ...actual,
    getSimilarityGraph: mocks.getSimilarityGraph,
  };
});

import { load } from './+page.server';

describe('similarity graph page load', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSimilarityGraph.mockReturnValue({
      nodes: [],
      edges: [],
      totalGroupsMatched: 0,
      groupsIncluded: 0,
    });
  });

  it('passes parsed filters to getSimilarityGraph for valid query parameters', async () => {
    const result = await load({
      url: new URL(
        'http://localhost/duplicates/graph?minConfidence=0.8&maxConfidence=0.95&status=pending,ignored&maxGroups=50',
      ),
      locals: { db: {} },
    } as never);

    expect(mocks.getSimilarityGraph).toHaveBeenCalledWith(
      {},
      {
        minConfidence: 0.8,
        maxConfidence: 0.95,
        status: ['pending', 'ignored'],
        maxGroups: 50,
      },
    );
    expect(result).toEqual({
      graph: {
        nodes: [],
        edges: [],
        totalGroupsMatched: 0,
        groupsIncluded: 0,
      },
      filters: {
        minConfidence: 0.8,
        maxConfidence: 0.95,
        status: ['pending', 'ignored'],
        maxGroups: 50,
      },
    });
  });

  it.each([
    'minConfidence=99',
    'minConfidence=-0.1',
    'maxConfidence=1.5',
    'minConfidence=not-a-number',
    'maxGroups=999',
    'maxGroups=0',
  ])('rejects invalid query parameters with HTTP 400 (%s)', async (query) => {
    await expect(
      load({
        url: new URL(`http://localhost/duplicates/graph?${query}`),
        locals: { db: {} },
      } as never),
    ).rejects.toMatchObject({ status: 400 });

    expect(mocks.getSimilarityGraph).not.toHaveBeenCalled();
  });
});
