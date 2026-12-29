import { errors, type Page } from '@playwright/test';
import { expect, test } from './fixtures/test-app';

async function confirmDeletion(page: Page, detailPath: string, jobId: string) {
  await page.route('**/api/v1/batch/delete-non-primary', (route) =>
    route.fulfill({ status: 202, json: { data: { jobId } } }),
  );
  await page.goto(detailPath);
  await page.getByRole('button', { name: 'Delete Duplicates', exact: true }).click();
  await page
    .getByRole('dialog', { name: 'Delete Non-Primary Documents', exact: true })
    .getByRole('button', { name: 'Delete Documents', exact: true })
    .click();
}

async function completeJob(page: Page, jobId: string, result: Record<string, unknown>) {
  await page.route(`**/api/v1/jobs/${jobId}/progress`, (route) =>
    route.fulfill({
      contentType: 'text/event-stream',
      body: `event: complete\ndata: ${JSON.stringify({ status: 'completed', ...result })}\n\n`,
    }),
  );
}

test.afterEach(({ clearDB }) => clearDB());

for (const outcome of ['already missing', 'disconnected'] as const) {
  test(`GroupActionBar refreshes once when deletion is ${outcome} without a prompt`, async ({
    page,
    seedDB,
  }) => {
    const detailPath = `/duplicates/${seedDB().groupIds[0]}`;
    const jobId = 'detail-delete';
    let refreshes = 0;
    await page.route(`**${detailPath}/__data.json*`, (route) => {
      refreshes++;
      return route.continue();
    });

    if (outcome === 'already missing') {
      await completeJob(page, jobId, {
        deletedDocuments: 1,
        alreadyMissingDocuments: 1,
        deletedGroups: 1,
      });
    } else {
      test.setTimeout(45_000);
      await page.route(`**/api/v1/jobs/${jobId}/progress`, (route) => route.abort('failed'));
      await page.route(`**/api/v1/jobs/${jobId}`, (route) => route.fulfill({ status: 503 }));
    }
    await confirmDeletion(page, detailPath, jobId);

    const feedback = outcome === 'already missing' ? /already missing/ : /Lost connection/;
    await expect(page.getByRole('status').filter({ hasText: feedback })).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByRole('dialog', { name: 'Delete Complete' })).toHaveCount(0);
    await expect.poll(() => refreshes, { message: 'The group must reload exactly once' }).toBe(1);
    await expect(page.getByRole('button', { name: 'Delete Duplicates' })).toBeEnabled();
    expect(refreshes).toBe(1);
  });
}

test('GroupActionBar stays on the group after Undo then Close', async ({ page, seedDB }) => {
  const detailPath = `/duplicates/${seedDB().groupIds[0]}`;
  const deleteJobId = 'detail-delete';
  const restoreJobId = 'detail-restore';
  const planId = 'detail-plan';
  await completeJob(page, deleteJobId, { planId, deletedDocuments: 1, deletedGroups: 1 });
  await page.route(`**/api/v1/batch/deletions/${planId}/restore`, (route) =>
    route.fulfill({ status: 202, json: { data: { jobId: restoreJobId } } }),
  );
  await completeJob(page, restoreJobId, { restored: 1 });
  await page.route('**/api/v1/paperless/trash', (route) =>
    route.fulfill({ json: { data: { count: 1 } } }),
  );
  await confirmDeletion(page, detailPath, deleteJobId);

  const prompt = page.getByRole('dialog', { name: 'Delete Complete', exact: true });
  await prompt.getByRole('button', { name: 'Undo', exact: true }).click();
  await page
    .getByRole('dialog', { name: 'Restore deletion run', exact: true })
    .getByRole('button', { name: 'Restore documents', exact: true })
    .click();
  await expect(prompt.getByRole('status').filter({ hasText: 'Restored 1 document' })).toBeVisible();

  await prompt.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(prompt).toBeHidden();
  const leftGroup = await page
    .waitForURL((url) => url.pathname !== detailPath, { timeout: 5000 })
    .then(
      () => true,
      (error: unknown) => {
        if (!(error instanceof errors.TimeoutError)) throw error;
        return false;
      },
    );
  expect(leftGroup, 'Closing after Undo must not navigate away from the group').toBe(false);
});
