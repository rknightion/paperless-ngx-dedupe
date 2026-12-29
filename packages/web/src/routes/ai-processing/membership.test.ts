import { createRawSnippet } from 'svelte';
import { render } from 'svelte/server';
import { assert, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  aiProcessingResult,
  createDatabaseWithHandle,
  document,
  migrateDatabase,
  resolveProcessScope,
  setAiConfig,
} from '@paperless-dedupe/core';
import { GET as getStats } from '../api/v1/ai/stats/+server';
import { load as loadLayout } from './+layout.server';
import Layout from './+layout.svelte';
import { load as loadHistory } from './history/+page.server';
import { load as loadQueue } from './queue/+page.server';
import QueuePage from './queue/+page.svelte';
import { load as loadReview } from './review/+page.server';

vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/ai-processing/queue') } }));

function ids(items: { id: string }[]) {
  return items.map(({ id }) => id).sort();
}

it('aligns AI processing tabs and badges without changing raw stats', async () => {
  const { db, sqlite } = createDatabaseWithHandle(':memory:');
  try {
    await migrateDatabase(sqlite);
    setAiConfig(db, { includedTagNames: [], excludedTagNames: [] });
    const fixtures = [
      { id: 'pending', appliedStatus: 'pending_review', failureType: null },
      { id: 'failure', appliedStatus: 'failed', failureType: 'timeout' },
      { id: 'skipped', appliedStatus: 'skipped', failureType: 'no_content' },
      { id: 'conflict', appliedStatus: 'failed', failureType: 'review_conflict' },
    ];
    const createdAt = '2026-01-01T00:00:00Z';
    db.insert(document)
      .values(
        [...fixtures.map(({ id }) => id), 'unprocessed'].map((id, index) => ({
          id: `doc-${id}`,
          paperlessId: index + 1,
          title: `Synthetic ${id}`,
          syncedAt: createdAt,
        })),
      )
      .run();
    db.insert(aiProcessingResult)
      .values(
        fixtures.map((fixture, index) => ({
          ...fixture,
          documentId: `doc-${fixture.id}`,
          paperlessId: index + 1,
          provider: 'synthetic',
          model: 'fixture',
          createdAt,
        })),
      )
      .run();

    const locals = { db, config: { AI_ENABLED: true, PAPERLESS_URL: 'http://paperless.test' } };
    const event = (path: string) => ({ locals, url: new URL(path, 'http://localhost') }) as never;
    const queue = await loadQueue(event('/ai-processing/queue'));
    const review = await loadReview(event('/ai-processing/review'));
    const history = await loadHistory(event('/ai-processing/history'));
    const failedHistory = await loadHistory(event('/ai-processing/history?status=failed'));
    const skippedHistory = await loadHistory(event('/ai-processing/history?status=skipped'));
    const layout = await loadLayout(event('/ai-processing/queue'));
    assert(queue && review && history && failedHistory && skippedHistory && layout);
    const { body } = render(Layout, {
      props: {
        data: layout as never,
        children: createRawSnippet(() => ({ render: () => '<div></div>' })),
      },
    });
    const nav = body.match(/<nav[^>]*aria-label="AI processing sections"[^>]*>(.*?)<\/nav>/s)?.[1];
    const badges = [...(nav ?? '').matchAll(/<a\b[^>]*>(.*?)<\/a>/gs)].map(([, link]) =>
      link
        .replace(/<[^>]*>/g, '')
        .replace(/\s+/g, ' ')
        .trim(),
    );
    const stats = await getStats(event('/api/v1/ai/stats'));

    expect.soft(ids(queue.unprocessed.items)).toEqual(['doc-unprocessed']);
    expect.soft(ids(queue.failed.items)).toEqual(['failure']);
    expect.soft(ids(queue.skipped.items)).toEqual(['skipped']);
    expect
      .soft(queue)
      .toMatchObject({ unprocessed: { total: 1 }, failed: { total: 1 }, skipped: { total: 1 } });
    expect.soft(ids(review.results)).toEqual(['conflict', 'pending']);
    expect.soft(ids(history.results)).toEqual(['failure', 'skipped']);
    expect.soft(history.total).toBe(2);
    expect.soft(ids(failedHistory.results)).toEqual(['conflict', 'failure']);
    expect.soft(ids(skippedHistory.results)).toEqual(['skipped']);
    expect.soft(badges).toEqual(['Queue 3', 'Review 2', 'History 2', 'Custom fields']);
    expect
      .soft(resolveProcessScope(db, { type: 'failed_only' }).documentIds)
      .toEqual(['doc-failure']);
    expect(stats.status).toBe(200);
    expect((await stats.json()).data).toMatchObject({
      totalProcessed: 4,
      unprocessed: 1,
      pendingReview: 1,
      failed: 2,
      skipped: 1,
    });
  } finally {
    sqlite.close();
  }
});

it('shows bulk retry only for eligible AI failures', async () => {
  const { db, sqlite } = createDatabaseWithHandle(':memory:');
  try {
    await migrateDatabase(sqlite);
    const createdAt = '2026-01-01T00:00:00Z';
    const fixtures = [
      { id: 'dismiss-only', paperlessId: 1, failureType: 'no_suggestions' },
      { id: 'legacy-failure', paperlessId: 2, failureType: null },
    ];
    db.insert(document)
      .values(
        fixtures.map(({ id, paperlessId }) => ({
          id,
          paperlessId,
          title: id,
          syncedAt: createdAt,
        })),
      )
      .run();
    db.insert(aiProcessingResult)
      .values(
        fixtures.map(({ id, paperlessId, failureType }) => ({
          documentId: id,
          paperlessId,
          failureType,
          appliedStatus: 'failed',
          provider: 'synthetic',
          model: 'fixture',
          createdAt,
        })),
      )
      .run();

    const locals = { db, config: { AI_ENABLED: true, PAPERLESS_URL: 'http://paperless.test' } };
    const event = { locals, url: new URL('http://localhost/ai-processing/queue') } as never;

    async function checkBulkRetry(visible: boolean) {
      const layout = await loadLayout(event);
      const queue = await loadQueue(event);
      assert(layout && queue);
      const layoutBody = render(Layout, {
        props: {
          data: layout as never,
          children: createRawSnippet(() => ({ render: () => '<div></div>' })),
        },
      }).body;
      const queueBody = render(QueuePage, {
        props: { data: { ...layout, ...queue } as never },
        context: new Map([['ai-layout', { isProcessing: false }]]),
      }).body;
      expect
        .soft(layoutBody.includes('Retry failed'), 'Layout bulk retry visibility')
        .toBe(visible);
      expect
        .soft(queueBody.includes('Retry all failed'), 'Queue bulk retry visibility')
        .toBe(visible);
      expect.soft(queueBody).toMatch(/>\s*Dismiss\s*</);
    }

    await checkBulkRetry(true);
    expect
      .soft(resolveProcessScope(db, { type: 'failed_only' }).documentIds)
      .toEqual(['legacy-failure']);

    db.update(aiProcessingResult)
      .set({ failureType: 'review_conflict' })
      .where(eq(aiProcessingResult.documentId, 'legacy-failure'))
      .run();

    await checkBulkRetry(false);
    expect.soft(resolveProcessScope(db, { type: 'failed_only' }).documentIds).toEqual([]);
    const stats = await getStats({ locals } as never);
    expect((await stats.json()).data).toMatchObject({ failed: 2 });
  } finally {
    sqlite.close();
  }
});
