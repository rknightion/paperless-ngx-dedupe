import { test, expect } from './fixtures/test-app';
import type { Page } from '@playwright/test';
import { nanoid } from 'nanoid';

test.describe('Global activity', () => {
  test.beforeEach(async ({ seedDB }) => {
    seedDB();
  });

  test.afterEach(async ({ clearDB }) => {
    clearDB();
  });

  test('keeps a started sync visible after navigating to Documents', async ({ page }) => {
    const jobId = nanoid();
    let syncStarted = false;
    await mockActivityJob(page, jobId, () => syncStarted);
    await page.route('**/api/v1/sync', async (route) => {
      if (route.request().method() !== 'POST') {
        await route.continue();
        return;
      }
      syncStarted = true;
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ data: { jobId } }),
      });
    });
    await page.goto('/');

    await page.getByRole('button', { name: 'Sync Now' }).click();

    await page.getByRole('complementary').getByRole('link', { name: 'Documents' }).click();

    await expect(page.getByTestId(`activity-job-${jobId}`)).toBeVisible();
  });

  test('collapses and reopens the Activity panel from the keyboard', async ({ page }) => {
    const jobId = nanoid();
    await mockActivityJob(page, jobId);
    await page.goto('/documents');

    const panel = page.getByRole('region', { name: 'Activity', exact: true });
    const toggle = panel.getByRole('button', { name: /Activity/ });
    const job = page.getByTestId(`activity-job-${jobId}`);
    await expect(job).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await toggle.focus();
    await page.keyboard.press('Enter');
    await expect(toggle).toBeFocused();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(job).toBeHidden();

    await page.keyboard.press('Space');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(job).toBeVisible();
  });

  for (const terminalStatus of ['completed', 'failed'] as const) {
    test(`checks REST state after a dropped connection and announces ${terminalStatus}`, async ({
      page,
    }) => {
      const jobId = nanoid();
      let droppedConnection = false;
      let jobReads = 0;
      let releaseTerminalRead: (() => void) | undefined;
      const terminalRead = new Promise<void>((resolve) => {
        releaseTerminalRead = resolve;
      });

      await mockActivityJob(page, jobId);
      await page.route(`**/api/v1/jobs/${jobId}/progress`, async (route) => {
        if (!droppedConnection) {
          droppedConnection = true;
          await route.abort('failed');
          return;
        }
        await route.abort('failed');
      });
      await page.route(`**/api/v1/jobs/${jobId}`, async (route) => {
        jobReads += 1;
        const completed = jobReads > 1;
        if (completed) await terminalRead;
        await route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify({
            data: {
              id: jobId,
              type: 'sync',
              status: completed ? terminalStatus : 'running',
              progress: completed && terminalStatus === 'completed' ? 1 : 0.25,
              progressMessage: completed ? `Sync ${terminalStatus}` : 'Synchronising documents',
            },
          }),
        });
      });

      await page.goto('/documents');

      const activity = page.getByTestId(`activity-job-${jobId}`);
      await expect.poll(() => droppedConnection).toBe(true);
      await expect(activity).toHaveAttribute('data-job-state', 'running');
      await expect(activity).not.toContainText('Failed');
      releaseTerminalRead?.();
      await expect(activity).toHaveAttribute('data-job-state', terminalStatus);
      if (terminalStatus === 'completed') await expect(activity).not.toContainText('Failed');
      await expect(
        page.locator('[aria-live="polite"]').filter({ hasText: `sync ${terminalStatus}.` }),
      ).toHaveCount(1);
      expect(droppedConnection).toBe(true);
    });
  }

  test('does not rediscover an active job dismissed during this browser session', async ({
    page,
  }) => {
    const jobId = nanoid();
    await mockActivityJob(page, jobId);

    await page.goto('/documents');

    const activity = page.getByTestId(`activity-job-${jobId}`);
    await expect(activity).toBeVisible();
    await page.getByRole('button', { name: 'Dismiss sync activity' }).click();
    await expect(activity).toBeHidden();

    await page.waitForTimeout(2_250);
    await expect(activity).toBeHidden();
  });

  test('supports pause, resume, and confirmed cancel controls and announces job states', async ({
    page,
  }) => {
    const jobId = nanoid();
    let status: 'running' | 'paused' | 'cancelled' = 'running';

    await page.route('**/api/v1/jobs**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname !== '/api/v1/jobs') return route.continue();
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          data:
            status === 'cancelled'
              ? []
              : [
                  {
                    id: jobId,
                    type: 'sync',
                    status,
                    progress: 0.4,
                    progressMessage: 'Synchronising documents',
                  },
                ],
        }),
      });
    });
    await page.route(`**/api/v1/jobs/${jobId}`, async (route) => {
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          data: {
            id: jobId,
            type: 'sync',
            status,
            progress: 0.4,
            progressMessage: 'Synchronising documents',
          },
        }),
      });
    });
    await page.route(`**/api/v1/jobs/${jobId}/progress`, async (route) => {
      await route.fulfill({
        contentType: 'text/event-stream',
        body: `event: progress\ndata: {"progress":0.4,"status":"${status}"}\n\n`,
      });
    });
    await page.route(`**/api/v1/jobs/${jobId}/pause`, async (route) => {
      status = 'paused';
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ data: { jobId, status: 'paused' } }),
      });
    });
    await page.route(`**/api/v1/jobs/${jobId}/resume`, async (route) => {
      status = 'running';
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ data: { jobId, status: 'running' } }),
      });
    });
    await page.route(`**/api/v1/jobs/${jobId}/cancel`, async (route) => {
      status = 'cancelled';
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ data: { jobId, status: 'cancelled' } }),
      });
    });

    await page.goto('/documents');

    const activityItem = page.getByTestId(`activity-job-${jobId}`);
    await expect(activityItem).toHaveAttribute('data-job-state', 'running');
    await expect(activityItem.getByRole('button', { name: 'Pause sync job' })).toBeVisible();
    await expect(activityItem.getByRole('button', { name: 'Cancel sync job' })).toBeVisible();
    await expect(activityItem.getByRole('button', { name: 'Resume sync job' })).toHaveCount(0);

    await activityItem.getByRole('button', { name: 'Pause sync job' }).click();
    await expect(activityItem).toHaveAttribute('data-job-state', 'paused');
    await expect(
      page.locator('[aria-live="polite"]').filter({ hasText: 'sync paused.' }),
    ).toHaveCount(1);
    await expect(activityItem.getByRole('button', { name: 'Resume sync job' })).toBeVisible();
    await expect(activityItem.getByRole('button', { name: 'Pause sync job' })).toHaveCount(0);

    await activityItem.getByRole('button', { name: 'Resume sync job' }).click();
    await expect(activityItem).toHaveAttribute('data-job-state', 'running');
    await expect(activityItem.getByRole('button', { name: 'Pause sync job' })).toBeVisible();

    await activityItem.getByRole('button', { name: 'Cancel sync job' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Cancel job', exact: true }).click();
    await expect(activityItem).toHaveAttribute('data-job-state', 'cancelled');
    await expect(
      page.locator('[aria-live="polite"]').filter({ hasText: 'sync cancelled.' }),
    ).toHaveCount(1);
    await expect(activityItem.getByRole('button', { name: /Pause|Resume|Cancel/ })).toHaveCount(0);
  });
});

async function mockActivityJob(page: Page, jobId: string, include = () => true) {
  await page.route('**/api/v1/jobs**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname !== '/api/v1/jobs') return route.continue();
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        data: include()
          ? [
              {
                id: jobId,
                type: 'sync',
                status: 'running',
                progress: 0.25,
                progressMessage: 'Synchronising documents',
              },
            ]
          : [],
      }),
    });
  });
  await page.route(`**/api/v1/jobs/${jobId}`, async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        data: {
          id: jobId,
          type: 'sync',
          status: 'running',
          progress: 0.25,
          progressMessage: 'Synchronising documents',
        },
      }),
    });
  });
  await page.route(`**/api/v1/jobs/${jobId}/progress`, async (route) => {
    await route.fulfill({
      contentType: 'text/event-stream',
      body: 'event: progress\ndata: {"progress":0.25,"status":"running"}\n\n',
    });
  });
}
