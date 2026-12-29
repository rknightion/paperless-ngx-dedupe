import { describe, expect, it, vi } from 'vitest';
import { render } from 'svelte/server';

vi.mock('$app/env', () => ({ browser: false }));
vi.mock('$app/state', () => ({
  page: { url: new URL('http://localhost/duplicates?status=all&includeDeleted=true') },
}));

import DuplicateInboxList from './DuplicateInboxList.svelte';

const baseGroup = {
  memberCount: 2,
  confidenceScore: 0.95,
  jaccardSimilarity: 0.9,
  fuzzyTextRatio: 0.92,
  discriminativeScore: 0.88,
  updatedAt: '2026-01-15T00:00:00.000Z',
};

describe('DuplicateInboxList selection rendering', () => {
  it('excludes deleted rows from row selection checkboxes', () => {
    const { body } = render(DuplicateInboxList, {
      props: {
        groups: [
          {
            ...baseGroup,
            id: 'group-pending',
            primaryDocumentTitle: 'Pending Group',
            status: 'pending',
          },
          {
            ...baseGroup,
            id: 'group-deleted',
            primaryDocumentTitle: 'Deleted Group',
            status: 'deleted',
          },
        ],
        total: 2,
        limit: 25,
        offset: 0,
        paginationMode: 'legacy',
        selectedIds: new Set<string>(),
        onselectionchange: () => {},
        onpreview: () => {},
      },
    });

    expect(body).toContain('aria-label="Select Pending Group"');
    expect(body).not.toContain('aria-label="Select Deleted Group"');
  });

  it('names the member preview for an untitled group', () => {
    const { body } = render(DuplicateInboxList, {
      props: {
        groups: [
          {
            ...baseGroup,
            id: 'group-untitled',
            memberCount: 1,
            primaryDocumentTitle: null,
            status: 'pending',
          },
        ],
        total: 1,
        limit: 25,
        offset: 0,
        paginationMode: 'inbox',
        selectedIds: new Set<string>(),
        onselectionchange: () => {},
        onpreview: () => {},
      },
    });

    expect(body).toContain('aria-label="Preview 1 member in untitled group"');
  });

  it('disables select-all when the page only contains deleted rows', () => {
    const { body } = render(DuplicateInboxList, {
      props: {
        groups: [
          {
            ...baseGroup,
            id: 'group-deleted-only',
            primaryDocumentTitle: 'Deleted Only Group',
            status: 'deleted',
          },
        ],
        total: 1,
        limit: 25,
        offset: 0,
        paginationMode: 'inbox',
        selectedIds: new Set<string>(),
        onselectionchange: () => {},
        onpreview: () => {},
      },
    });

    expect(body).toMatch(
      /<input[^>]*disabled[^>]*aria-label="Select all groups on this page"|<input[^>]*aria-label="Select all groups on this page"[^>]*disabled/,
    );
  });

  it('offers no pager destinations and disables page size while busy', () => {
    const { body } = render(DuplicateInboxList, {
      props: {
        groups: [],
        total: 40,
        limit: 10,
        offset: 10,
        paginationMode: 'legacy',
        selectedIds: new Set<string>(),
        busy: true,
        onselectionchange: () => {},
        onpreview: () => {},
      },
    });

    expect(body).not.toContain('data-sveltekit-reload');
    expect(body.match(/<select\b[^>]*id="duplicate-page-size"[^>]*>/)?.[0]).toContain('disabled');
  });

  it('disables row and header selection checkboxes while busy', () => {
    const { body } = render(DuplicateInboxList, {
      props: {
        groups: [
          {
            ...baseGroup,
            id: 'group-pending',
            primaryDocumentTitle: 'Pending Group',
            status: 'pending',
          },
        ],
        total: 1,
        limit: 25,
        offset: 0,
        paginationMode: 'inbox',
        selectedIds: new Set<string>(['group-pending']),
        busy: true,
        onselectionchange: () => {},
        onpreview: () => {},
      },
    });

    expect(body).toMatch(
      /<input[^>]*disabled[^>]*aria-label="Select all groups on this page"|<input[^>]*aria-label="Select all groups on this page"[^>]*disabled/,
    );
    expect(body).toMatch(
      /<input[^>]*disabled[^>]*aria-label="Select Pending Group"|<input[^>]*aria-label="Select Pending Group"[^>]*disabled/,
    );
  });
});
