import { describe, expect, it, vi } from 'vitest';
import { render } from 'svelte/server';

vi.mock('$app/navigation', () => ({
  beforeNavigate: vi.fn(),
  goto: vi.fn(),
  refreshAll: vi.fn(),
}));

vi.mock('$app/state', () => ({
  page: {
    url: new URL('http://localhost/duplicates?queue=pending&correspondent=Alice'),
    data: { readOnly: false },
  },
}));

import DuplicatesPage from './+page.svelte';

describe('duplicates inbox page purge UI', () => {
  it('shows filtered summary counts while purge action and dialog show the global count across all filters', () => {
    const { body } = render(DuplicatesPage, {
      props: {
        data: {
          readOnly: false,
          groups: [],
          deletionRuns: [],
          total: 1,
          limit: 50,
          offset: 0,
          paginationMode: 'inbox',
          nextCursor: null,
          queueCounts: {
            pending: 1,
            highConfidence: 1,
            ambiguous: 0,
            ignored: 0,
            deleted: 1,
          },
          query: {
            queue: 'pending',
            correspondent: 'Alice',
            limit: 50,
          },
          filters: {
            queue: 'pending',
            correspondent: 'Alice',
            limit: 50,
          },
          paperlessUrl: 'http://paperless.internal',
          deletedGroupCount: 3,
        } as never,
      },
    });

    expect(body).toMatch(/Deleted groups<\/dt>\s*<dd[^>]*>1<\/dd>/);
    expect(body).toContain('Purge All 3 Deleted');
    expect(body).toMatch(/all 3 deleted group records across all filters/i);
  });
});
