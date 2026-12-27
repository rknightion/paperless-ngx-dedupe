import { describe, expect, it, vi } from 'vitest';
import {
  extractApiErrorMessage,
  fetchWizardGroupMembers,
  fetchWizardGroups,
  fetchWizardMatchCount,
  reconcileExcludedGroupsForThreshold,
  type ExcludedGroupEntry,
} from './wizard-helpers';

describe('wizard-helpers', () => {
  describe('reconcileExcludedGroupsForThreshold', () => {
    it('preserves exclusions still matching the new threshold and prunes only those below it', () => {
      const excluded = new Map<string, ExcludedGroupEntry>([
        ['grp-high', { memberCount: 2, confidenceScore: 0.99 }],
        ['grp-mid', { memberCount: 3, confidenceScore: 0.92 }],
        ['grp-low', { memberCount: 2, confidenceScore: 0.85 }],
      ]);

      const raised = reconcileExcludedGroupsForThreshold(excluded, 90);
      expect(raised.keptIds).toEqual(['grp-high', 'grp-mid']);
      expect(raised.removedIds).toEqual(['grp-low']);
      expect(raised.notice).toContain('kept 2 excluded groups');
      expect(raised.notice).toContain('removed 1');

      const lowered = reconcileExcludedGroupsForThreshold(excluded, 80);
      expect(lowered.keptIds).toEqual(['grp-high', 'grp-mid', 'grp-low']);
      expect(lowered.removedIds).toEqual([]);
      expect(lowered.notice).toContain('kept 3 excluded groups');

      const allPruned = reconcileExcludedGroupsForThreshold(
        new Map([['grp-low', { memberCount: 2, confidenceScore: 0.85 }]]),
        95,
      );
      expect(allPruned.keptIds).toEqual([]);
      expect(allPruned.removedIds).toEqual(['grp-low']);
      expect(allPruned.notice).toContain('removed 1 excluded group');

      expect(reconcileExcludedGroupsForThreshold(new Map(), 95)).toEqual({
        keptIds: [],
        removedIds: [],
        notice: null,
        pendingHint: null,
      });
    });
  });

  describe('extractApiErrorMessage', () => {
    it('reads error.message from API error payloads and falls back cleanly', () => {
      expect(extractApiErrorMessage({ error: { message: 'Database locked' } }, 'Fallback')).toBe(
        'Database locked',
      );
      expect(extractApiErrorMessage({ error: { message: '   ' } }, 'Fallback')).toBe('Fallback');
      expect(extractApiErrorMessage(null, 'Fallback')).toBe('Fallback');
    });
  });

  describe('fetchWizardMatchCount', () => {
    it('returns an explicit error on non-ok responses instead of zero matches', async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(
          new Response(
            JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: 'Database unavailable' } }),
            { status: 500, headers: { 'Content-Type': 'application/json' } },
          ),
        );

      const result = await fetchWizardMatchCount(fetchMock, 95);
      expect(result).toEqual({ ok: false, error: 'Database unavailable' });
    });

    it('falls back to HTTP status error when error JSON is absent or unparseable', async () => {
      const fetchMock = vi.fn().mockResolvedValue(new Response('Bad Gateway', { status: 502 }));

      const result = await fetchWizardMatchCount(fetchMock, 95);
      expect(result).toEqual({ ok: false, error: 'Failed to load matching groups (HTTP 502).' });
    });

    it('returns match counts on ok responses', async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ data: [], meta: { total: 4, totalMemberCount: 9 } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const result = await fetchWizardMatchCount(fetchMock, 90);
      expect(result).toEqual({ ok: true, total: 4, totalMemberCount: 9 });
    });
  });

  describe('fetchWizardGroups', () => {
    it('returns an explicit error on non-ok or network failure instead of empty groups', async () => {
      const serverErrorFetch = vi
        .fn()
        .mockResolvedValue(
          new Response(
            JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: 'Query failed' } }),
            { status: 500, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      expect(
        await fetchWizardGroups(serverErrorFetch, {
          thresholdPercent: 95,
          offset: 0,
          sortBy: 'confidence',
          sortOrder: 'desc',
        }),
      ).toEqual({ ok: false, error: 'Query failed' });

      const networkErrorFetch = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'));
      expect(
        await fetchWizardGroups(networkErrorFetch, {
          thresholdPercent: 95,
          offset: 0,
          sortBy: 'confidence',
          sortOrder: 'desc',
        }),
      ).toEqual({
        ok: false,
        error: 'Failed to load duplicate groups. Check your connection and try again.',
      });
    });
  });

  describe('fetchWizardGroupMembers', () => {
    it('returns failure without empty members when res.ok is false or members payload is invalid', async () => {
      const serverErrorFetch = vi
        .fn()
        .mockResolvedValue(
          new Response(
            JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Group not found' } }),
            { status: 404, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      const errRes = await fetchWizardGroupMembers(serverErrorFetch, 'grp-1');
      expect(errRes).toEqual({ id: 'grp-1', ok: false, error: 'Group not found' });
      expect('members' in errRes).toBe(false);

      const badShapeFetch = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ data: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      const shapeRes = await fetchWizardGroupMembers(badShapeFetch, 'grp-1');
      expect(shapeRes).toEqual({
        id: 'grp-1',
        ok: false,
        error: 'Failed to load group details: invalid response.',
      });
    });

    it('returns members on valid 200 responses', async () => {
      const members = [{ memberId: 'm1', documentId: 'd1', isPrimary: true, title: 'Doc' }];
      const okFetch = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ data: { members } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      const res = await fetchWizardGroupMembers(okFetch, 'grp-1');
      expect(res).toEqual({ id: 'grp-1', ok: true, members });
    });
  });
});
