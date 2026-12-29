import Database from 'better-sqlite3';
import { nanoid } from 'nanoid';
import { test, expect, DB_PATH } from './fixtures/test-app';
import { type SeedResult } from './seed-data';

function seedAppliedAiResult(documentId: string): void {
  const db = new Database(DB_PATH);
  db.prepare(
    `INSERT INTO ai_processing_result (
      id, document_id, paperless_id, provider, model, suggested_title,
      suggested_correspondent, suggested_tags_json, confidence_json,
      current_title, current_correspondent, current_tags_json,
      applied_status, failure_type, error_message, evidence, created_at,
      applied_at, applied_fields_json, pre_apply_title, applied_title
    ) VALUES (?, ?, 4, 'openai', 'e2e-model', 'Reviewed Document 4', NULL, NULL,
      '{"title":0.9,"correspondent":0,"documentType":0,"tags":0}',
      'Test Document 4', NULL, NULL, 'partial', NULL, NULL,
      'Applied after human review', '2025-12-31T00:00:00.000Z',
      '2026-01-04T00:00:00.000Z', '["title"]', 'Test Document 4', 'Reviewed Document 4')`,
  ).run('ai-sse-revert-audit', documentId);
  db.close();
}

test.describe('SSE recovery, terminal status, cancel OK check, and revert wording', () => {
  let seed: SeedResult;

  test.beforeEach(async ({ seedDB }) => {
    seed = seedDB();
  });

  test.afterEach(async ({ clearDB }) => {
    clearDB();
  });

  test('wizard deletion recovers from a dropped progress stream via status probe', async ({
    page,
  }) => {
    const jobId = `wiz-recover-${nanoid(8)}`;
    let sseAttempts = 0;
    let statusChecks = 0;

    await page.route('**/api/v1/batch/delete-non-primary', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({ data: { jobId } }),
      });
    });

    await page.route(`**/api/v1/jobs/${jobId}/progress`, async (route) => {
      sseAttempts += 1;
      if (sseAttempts === 1) {
        await route.abort('failed');
        return;
      }
      await route.fulfill({
        contentType: 'text/event-stream',
        body: [
          'event: complete',
          `data: ${JSON.stringify({
            status: 'completed',
            progress: 1,
            planId: 'plan-recovered',
            deletedDocuments: 1,
            alreadyMissingDocuments: 0,
            deletedGroups: 1,
          })}`,
          '',
          '',
        ].join('\n'),
      });
    });

    await page.route(`**/api/v1/jobs/${jobId}`, async (route) => {
      statusChecks += 1;
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          data: {
            id: jobId,
            type: 'batch_operation',
            status: 'running',
            progress: 0.5,
            progressMessage: 'Deleting documents',
          },
        }),
      });
    });

    await page.goto('/duplicates/wizard');
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await expect(page.getByText('Review Matching Groups', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await page.locator('div.font-medium', { hasText: 'Delete Non-Primary Documents' }).click();
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await page.getByLabel('I understand this action affects 1 groups').check();
    await page
      .getByLabel('I understand deleted documents will be moved to the Paperless-NGX recycle bin')
      .check();
    await page.getByRole('button', { name: 'Execute', exact: true }).click();

    await expect(page.getByRole('heading', { name: 'Operation Complete' })).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByText('Paperless-NGX Recycle Bin', { exact: true })).toBeVisible();
    await expect(page.getByText('Operation Failed')).toHaveCount(0);
    await expect(page.getByText('Job failed')).toHaveCount(0);
    expect(statusChecks).toBeGreaterThanOrEqual(1);
    expect(sseAttempts).toBeGreaterThanOrEqual(2);
  });

  test('wizard deletion reports Connection Lost rather than Job failed when stream stays offline', async ({
    page,
  }) => {
    test.setTimeout(45_000);
    const jobId = `wiz-offline-${nanoid(8)}`;

    await page.route('**/api/v1/batch/delete-non-primary', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({ data: { jobId } }),
      });
    });

    await page.route(`**/api/v1/jobs/${jobId}/progress`, (route) => route.abort('failed'));
    await page.route(`**/api/v1/jobs/${jobId}`, (route) =>
      route.fulfill({ status: 503, contentType: 'application/json', body: '{}' }),
    );

    await page.goto('/duplicates/wizard');
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await expect(page.getByText('Review Matching Groups', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await page.locator('div.font-medium', { hasText: 'Delete Non-Primary Documents' }).click();
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await page.getByLabel('I understand this action affects 1 groups').check();
    await page
      .getByLabel('I understand deleted documents will be moved to the Paperless-NGX recycle bin')
      .check();
    await page.getByRole('button', { name: 'Execute', exact: true }).click();

    await expect(page.getByRole('heading', { name: 'Connection Lost' })).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByText('Operation Failed')).toHaveCount(0);
    await expect(page.getByText('Operation Complete')).toHaveCount(0);
    await expect(
      page.getByRole('heading', { name: 'Paperless-NGX Recycle Bin', exact: true }),
    ).toHaveCount(0);
  });

  test('cancelled or failed deletion does not report success or open the recycle-bin prompt', async ({
    page,
  }) => {
    const jobId = `del-cancelled-${nanoid(8)}`;

    await page.route('**/api/v1/batch/delete-non-primary', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({ data: { jobId } }),
      });
    });

    await page.route(`**/api/v1/jobs/${jobId}/progress`, async (route) => {
      await route.fulfill({
        contentType: 'text/event-stream',
        body: `event: complete\ndata: ${JSON.stringify({ status: 'cancelled', progress: 0.2 })}\n\n`,
      });
    });

    await page.goto(`/duplicates/${seed.groupIds[0]}`);
    await page.getByRole('button', { name: 'Delete Duplicates', exact: true }).click();
    await page
      .getByRole('dialog', { name: 'Delete Non-Primary Documents', exact: true })
      .getByRole('button', { name: 'Delete Documents', exact: true })
      .click();

    await expect(page.getByRole('status').filter({ hasText: /cancelled/i })).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByRole('heading', { name: 'Delete Complete', exact: true })).toHaveCount(
      0,
    );
    await expect(
      page.getByRole('heading', { name: 'Paperless-NGX Recycle Bin', exact: true }),
    ).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Empty Recycle Bin' })).toHaveCount(0);
  });

  test('AI cancel reports success only after an OK response and revert uses revert wording', async ({
    page,
  }) => {
    seedAppliedAiResult(seed.documentIds[3]);

    const processJobId = `ai-proc-${nanoid(8)}`;
    const revertJobId = `ai-rev-${nanoid(8)}`;
    let cancelCallCount = 0;

    await page.route('**/api/v1/ai/process', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({ data: { jobId: processJobId } }),
      });
    });

    await page.route(`**/api/v1/jobs/${processJobId}/progress`, async (route) => {
      await route.fulfill({
        contentType: 'text/event-stream',
        body: 'event: progress\ndata: {"progress":0.25,"status":"running","message":"Processing 1 of 4"}\n\n',
      });
    });

    await page.route(`**/api/v1/jobs/${processJobId}`, async (route) => {
      const cancelled = cancelCallCount >= 2;
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          data: {
            id: processJobId,
            type: 'ai_processing',
            status: cancelled ? 'cancelled' : 'running',
            progress: 0.25,
            progressMessage: cancelled ? 'Processing cancelled' : 'Processing 1 of 4',
          },
        }),
      });
    });

    await page.route(`**/api/v1/jobs/${processJobId}/cancel`, async (route) => {
      cancelCallCount += 1;
      if (cancelCallCount === 1) {
        await route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({
            error: { code: 'CONFLICT', message: 'Cannot cancel job right now' },
          }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ data: { jobId: processJobId, status: 'cancelled' } }),
      });
    });

    await page.goto('/ai-processing/review?queue=history&limit=20');
    // Seeded history row makes the library partially processed, so the primary header button is Resume.
    await page.getByRole('button', { name: 'Resume', exact: true }).click();
    const cancel = page
      .getByRole('region', { name: 'AI processing job' })
      .getByRole('button', { name: 'Cancel AI processing job', exact: true });
    const cancellationToast = page
      .getByRole('status')
      .filter({ has: page.getByRole('button', { name: 'Dismiss notification' }) })
      .getByText('Processing cancelled', { exact: true });
    await expect(cancel).toBeVisible();

    // First cancel fails with 409: must NOT report cancellation success
    await cancel.click();
    await expect(page.getByText('Cannot cancel job right now')).toBeVisible();
    await expect(cancellationToast).toHaveCount(0);

    // Second cancel succeeds with 200: reports cancellation success
    await cancel.click();
    await expect(cancellationToast).toBeVisible();

    // Revert flow uses revert wording, not apply wording
    await page.route('**/api/v1/ai/results/ai-sse-revert-audit/revert/preview', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ data: { token: 'revert-plan-token-1234567890' } }),
      });
    });

    await page.route('**/api/v1/ai/results/ai-sse-revert-audit/revert', async (route) => {
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({ data: { jobId: revertJobId } }),
      });
    });

    await page.route(`**/api/v1/jobs/${revertJobId}/progress`, async (route) => {
      await route.fulfill({
        contentType: 'text/event-stream',
        body: `event: complete\ndata: ${JSON.stringify({
          status: 'completed',
          progress: 1,
          applied: 1,
          failed: 0,
          conflicts: 0,
        })}\n\n`,
      });
    });

    await page.getByRole('row').filter({ hasText: 'Test Document 4' }).click();
    await page.getByRole('button', { name: 'Revert selected audited fields' }).click();

    await expect(page.getByText('Reverted 1 result')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(/Applied \d+ result/)).toHaveCount(0);
    await expect(page.getByText(/Bulk apply/)).toHaveCount(0);
  });
});
