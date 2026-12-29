import {
  createDatabaseWithHandle,
  getJob,
  job,
  JobType,
  migrateDatabase,
  type AppDatabase,
} from '@paperless-dedupe/core';
import { eq } from 'drizzle-orm';
import { createRawSnippet } from 'svelte';
import { render } from 'svelte/server';
import { assert, expect, it, vi } from 'vitest';
import { load } from './+layout.server';
import Layout from './+layout.svelte';

vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/ai-processing/queue') } }));

async function withLayoutLoad(
  run: (db: AppDatabase, event: Parameters<typeof load>[0]) => Promise<void>,
) {
  const { db, sqlite } = createDatabaseWithHandle(':memory:');
  try {
    await migrateDatabase(sqlite);
    await run(db, {
      locals: { db, config: { AI_ENABLED: true, PAPERLESS_URL: 'http://paperless.test' } },
    } as Parameters<typeof load>[0]);
  } finally {
    sqlite.close();
  }
}

const pausedJob = {
  id: 'fixture-ai-paused',
  type: JobType.AI_PROCESSING,
  status: 'paused',
  progress: 0.4,
  progressMessage: 'Processed two of five documents',
  createdAt: '2026-01-01T00:00:00.000Z',
};

it('returns a paused AI job even when a terminal job is newer', async () => {
  await withLayoutLoad(async (db, event) => {
    db.insert(job)
      .values([
        pausedJob,
        {
          id: 'fixture-ai-completed',
          type: JobType.AI_PROCESSING,
          status: 'completed',
          createdAt: '2026-01-02T00:00:00.000Z',
        },
        {
          id: 'fixture-sync-running',
          type: JobType.SYNC,
          status: 'running',
          createdAt: '2026-01-03T00:00:00.000Z',
        },
      ])
      .run();

    const layout = await load(event);
    assert(layout);
    expect(layout.activeJob).toMatchObject({ id: pausedJob.id, status: 'paused' });

    db.update(job).set({ status: 'cancelled' }).where(eq(job.id, pausedJob.id)).run();
    const afterCancel = await load(event);
    assert(afterCancel);
    expect(afterCancel.activeJob).toBeNull();
  });
});

it('renders a paused AI job with progress and Resume and Cancel controls', async () => {
  await withLayoutLoad(async (db, event) => {
    const layout = await load(event);
    db.insert(job).values(pausedJob).run();
    const activeJob = getJob(db, pausedJob.id);
    assert(layout && activeJob);
    const { body } = render(Layout, {
      props: {
        data: { ...layout, activeJob } as never,
        children: createRawSnippet(() => ({ render: () => '<div></div>' })),
      },
    });

    expect(body).toContain('Processing paused');
    expect(body).toContain('aria-valuenow="40"');
    expect(body).toMatch(/<button[^>]*aria-label="Resume AI processing job"/);
    expect(body).toMatch(/<button[^>]*aria-label="Cancel AI processing job"/);
    expect(body).not.toContain('Processing documents...');
  });
});
