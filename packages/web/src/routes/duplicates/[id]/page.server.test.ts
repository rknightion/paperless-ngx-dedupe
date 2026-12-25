import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getDuplicateGroupLight: vi.fn(),
  getDedupConfig: vi.fn(),
  getNextDuplicateGroupId: vi.fn().mockReturnValue(null),
  getPreviousDuplicateGroupId: vi.fn().mockReturnValue(null),
}));

vi.mock('@paperless-dedupe/core', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ...mocks,
}));

import { load } from './+page.server';

describe('duplicate detail page load', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getDuplicateGroupLight.mockReturnValue({
      id: 'group-1',
      members: [
        { documentId: 'doc-1', paperlessId: 101, isPrimary: true },
        { documentId: 'doc-2', paperlessId: 202, isPrimary: false },
      ],
    });
    mocks.getDedupConfig.mockReturnValue({
      confidenceWeightJaccard: 0.4,
      confidenceWeightFuzzy: 0.6,
      discriminativePenaltyStrength: 0.2,
    });
  });

  it('returns browser-safe signed media URLs for every duplicate member', async () => {
    const result = (await load({
      params: { id: 'group-1' },
      url: new URL('http://localhost/duplicates/group-1'),
      locals: {
        db: {},
        config: {
          PAPERLESS_URL: 'http://paperless.internal',
          PAPERLESS_API_TOKEN: 'paperless-secret',
        },
      },
    } as never)) as {
      mediaByDocumentId: Record<string, { thumbnailUrl: string; previewUrl: string }>;
    };

    expect(Object.keys(result.mediaByDocumentId)).toEqual(['doc-1', 'doc-2']);

    for (const [documentId, paperlessId] of [
      ['doc-1', 101],
      ['doc-2', 202],
    ] as const) {
      const media = result.mediaByDocumentId[documentId];
      expect(media?.thumbnailUrl).toMatch(
        new RegExp(`^/api/v1/paperless/documents/${paperlessId}/thumb\\?access=\\d+\\.[\\w-]+$`),
      );
      expect(media?.previewUrl).toMatch(
        new RegExp(`^/api/v1/paperless/documents/${paperlessId}/preview\\?access=\\d+\\.[\\w-]+$`),
      );
      expect(media?.thumbnailUrl).not.toContain('paperless-secret');
      expect(media?.previewUrl).not.toContain('paperless-secret');
    }
  });

  it('returns both nextGroupId and previousGroupId using returnParams queue, correspondent, and confidence bounds', async () => {
    mocks.getNextDuplicateGroupId.mockReturnValue('group-2');
    mocks.getPreviousDuplicateGroupId.mockReturnValue('group-0');

    const result = (await load({
      params: { id: 'group-1' },
      url: new URL(
        'http://localhost/duplicates/group-1?returnParams=' +
          encodeURIComponent(
            'queue=high-confidence&correspondent=Alice+Corp&minConfidence=0.8&maxConfidence=0.9',
          ),
      ),
      locals: {
        db: {},
        config: {
          PAPERLESS_URL: 'http://paperless.internal',
          PAPERLESS_API_TOKEN: 'paperless-secret',
        },
      },
    } as never)) as {
      nextGroupId: string | null;
      previousGroupId: string | null;
    };

    expect(mocks.getNextDuplicateGroupId).toHaveBeenCalledWith(
      {},
      {
        queue: 'high-confidence',
        correspondent: 'Alice Corp',
        minConfidence: 0.8,
        maxConfidence: 0.9,
        afterGroupId: 'group-1',
      },
    );
    expect(mocks.getPreviousDuplicateGroupId).toHaveBeenCalledWith(
      {},
      {
        queue: 'high-confidence',
        correspondent: 'Alice Corp',
        minConfidence: 0.8,
        maxConfidence: 0.9,
        beforeGroupId: 'group-1',
      },
    );
    expect(result.nextGroupId).toBe('group-2');
    expect(result.previousGroupId).toBe('group-0');
  });

  it('ignores empty, out-of-range, and inverted confidence bounds in returnParams', async () => {
    await load({
      params: { id: 'group-1' },
      url: new URL(
        'http://localhost/duplicates/group-1?returnParams=' +
          encodeURIComponent('queue=pending&minConfidence=&maxConfidence=2'),
      ),
      locals: {
        db: {},
        config: {
          PAPERLESS_URL: 'http://paperless.internal',
          PAPERLESS_API_TOKEN: 'paperless-secret',
        },
      },
    } as never);

    expect(mocks.getPreviousDuplicateGroupId).toHaveBeenCalledWith(
      {},
      {
        queue: 'pending',
        correspondent: undefined,
        minConfidence: undefined,
        maxConfidence: undefined,
        beforeGroupId: 'group-1',
      },
    );

    vi.clearAllMocks();
    mocks.getDuplicateGroupLight.mockReturnValue({
      id: 'group-1',
      members: [
        { documentId: 'doc-1', paperlessId: 101, isPrimary: true },
        { documentId: 'doc-2', paperlessId: 202, isPrimary: false },
      ],
    });
    mocks.getDedupConfig.mockReturnValue({
      confidenceWeightJaccard: 0.4,
      confidenceWeightFuzzy: 0.6,
      discriminativePenaltyStrength: 0.2,
    });

    await load({
      params: { id: 'group-1' },
      url: new URL(
        'http://localhost/duplicates/group-1?returnParams=' +
          encodeURIComponent('queue=pending&minConfidence=0.95&maxConfidence=0.8'),
      ),
      locals: {
        db: {},
        config: {
          PAPERLESS_URL: 'http://paperless.internal',
          PAPERLESS_API_TOKEN: 'paperless-secret',
        },
      },
    } as never);

    expect(mocks.getPreviousDuplicateGroupId).toHaveBeenCalledWith(
      {},
      {
        queue: 'pending',
        correspondent: undefined,
        minConfidence: undefined,
        maxConfidence: undefined,
        beforeGroupId: 'group-1',
      },
    );
  });
});
