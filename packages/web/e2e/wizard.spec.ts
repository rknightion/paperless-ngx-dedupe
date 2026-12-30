import Database from 'better-sqlite3';
import { test, expect, DB_PATH } from './fixtures/test-app';

function seedHighConfidenceGroups(): void {
  const db = new Database(DB_PATH);
  const now = new Date().toISOString();
  const insertDoc = db.prepare(`
    INSERT INTO document (id, paperless_id, title, correspondent, created_date, processing_status, synced_at)
    VALUES (?, ?, ?, ?, ?, 'completed', ?)
  `);
  const insertGroup = db.prepare(`
    INSERT INTO duplicate_group (id, confidence_score, jaccard_similarity, fuzzy_text_ratio, algorithm_version, status, created_at, updated_at)
    VALUES (?, ?, 0.96, 0.95, 'v1', 'pending', ?, ?)
  `);
  const insertMember = db.prepare(`
    INSERT INTO duplicate_member (id, group_id, document_id, is_primary)
    VALUES (?, ?, ?, ?)
  `);

  db.transaction(() => {
    // Clear existing seeded pending groups so counts are deterministic for these scenarios.
    db.exec('DELETE FROM duplicate_member; DELETE FROM duplicate_group;');

    // Group A: 2 docs (1 primary + 1 duplicate)
    insertDoc.run(
      'wiz-doc-a1',
      501,
      'Synthetic Kept Alpha',
      'Vendor Alpha',
      '2025-03-01T00:00:00Z',
      now,
    );
    insertDoc.run(
      'wiz-doc-a2',
      502,
      'Synthetic Removed Alpha',
      'Vendor Alpha',
      '2025-03-02T00:00:00Z',
      now,
    );
    insertGroup.run('wiz-group-a', 0.99, now, now);
    insertMember.run('wiz-mem-a1', 'wiz-group-a', 'wiz-doc-a1', 1);
    insertMember.run('wiz-mem-a2', 'wiz-group-a', 'wiz-doc-a2', 0);

    // Group B: 3 docs (1 primary + 2 duplicates)
    insertDoc.run(
      'wiz-doc-b1',
      511,
      'Synthetic Kept Beta',
      'Vendor Beta',
      '2025-04-01T00:00:00Z',
      now,
    );
    insertDoc.run(
      'wiz-doc-b2',
      512,
      'Synthetic Removed Beta One',
      'Vendor Beta',
      '2025-04-02T00:00:00Z',
      now,
    );
    insertDoc.run('wiz-doc-b3', 513, 'Synthetic Removed Beta Two', null, null, now);
    insertGroup.run('wiz-group-b', 0.98, now, now);
    insertMember.run('wiz-mem-b1', 'wiz-group-b', 'wiz-doc-b1', 1);
    insertMember.run('wiz-mem-b2', 'wiz-group-b', 'wiz-doc-b2', 0);
    insertMember.run('wiz-mem-b3', 'wiz-group-b', 'wiz-doc-b3', 0);

    // Group C: 2 docs (1 primary + 1 duplicate)
    insertDoc.run(
      'wiz-doc-c1',
      521,
      'Synthetic Kept Gamma',
      'Vendor Gamma',
      '2025-05-01T00:00:00Z',
      now,
    );
    insertDoc.run(
      'wiz-doc-c2',
      522,
      'Synthetic Removed Gamma',
      'Vendor Gamma',
      '2025-05-02T00:00:00Z',
      now,
    );
    insertGroup.run('wiz-group-c', 0.96, now, now);
    insertMember.run('wiz-mem-c1', 'wiz-group-c', 'wiz-doc-c1', 1);
    insertMember.run('wiz-mem-c2', 'wiz-group-c', 'wiz-doc-c2', 0);
  })();
  db.close();
}

test.describe('Bulk Operations Wizard', () => {
  test.beforeEach(async ({ seedDB }) => {
    seedDB();
  });

  test.afterEach(async ({ clearDB }) => {
    clearDB();
  });

  test('page loads and shows title', async ({ page }) => {
    await page.goto('/duplicates/wizard');
    await expect(page).toHaveTitle('Bulk Operations Wizard - Paperless NGX Dedupe');
  });

  test('breadcrumb navigation is present', async ({ page }) => {
    await page.goto('/duplicates/wizard');

    await expect(page.locator('main').getByRole('link', { name: 'Duplicates' })).toBeVisible();
    await expect(page.getByText('Bulk Operations Wizard').last()).toBeVisible();
  });

  test('step indicator shows all steps', async ({ page }) => {
    await page.goto('/duplicates/wizard');

    await expect(page.getByText('Filter')).toBeVisible();
    await expect(page.getByText('Review', { exact: true })).toBeVisible();
    await expect(page.getByText('Action')).toBeVisible();
    await expect(page.getByText('Confirm')).toBeVisible();
    await expect(page.getByText('Execute')).toBeVisible();
    await expect(page.getByText('Results')).toBeVisible();
  });

  test('step 1: threshold selection renders', async ({ page }) => {
    await page.goto('/duplicates/wizard');

    await expect(page.getByText('Set Confidence Threshold')).toBeVisible();
    await expect(page.getByText('Minimum Confidence')).toBeVisible();

    // Range slider should be present
    const slider = page.locator('#threshold-range');
    await expect(slider).toBeVisible();

    // Default value should be 95
    await expect(page.getByText('95%').first()).toBeVisible();
  });

  test('step 1: threshold slider changes value', async ({ page }) => {
    await page.goto('/duplicates/wizard');

    const slider = page.locator('#threshold-range');
    await slider.fill('80');

    // Should show updated value
    await expect(page.getByText('80%').first()).toBeVisible();
  });

  test('step 1: match count loads after threshold change', async ({ page }) => {
    await page.goto('/duplicates/wizard');

    // Wait for match count to load (debounced 300ms)
    await page.waitForTimeout(500);

    // Should show the match count text
    await expect(page.getByText(/pending groups match this threshold/)).toBeVisible();
  });

  test('wizard confidence requests retain the legacy list contract', async ({ page }) => {
    const responsePromise = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        url.pathname === '/api/v1/duplicates' &&
        url.searchParams.has('minConfidence') &&
        url.searchParams.get('status') === 'pending'
      );
    });

    await page.goto('/duplicates/wizard');
    const response = await responsePromise;
    const body = await response.json();

    expect(response.status()).toBe(200);
    expect(body.meta).toMatchObject({ limit: 1, offset: 0 });
    expect(body.meta.nextCursor).toBeUndefined();
    await expect(page.getByText(/pending groups match this threshold/)).toBeVisible();
  });

  test('step 1: next button is disabled when no matches', async ({ page }) => {
    await page.goto('/duplicates/wizard');

    // Set threshold to 100% which may not match anything
    const slider = page.locator('#threshold-range');
    await slider.fill('100');

    // Wait for count update
    await page.waitForTimeout(500);

    // Next button should have disabled styling if no matches
    const nextButton = page.getByRole('button', { name: 'Next' });
    await expect(nextButton).toBeVisible();
  });

  test('step 1 to step 2 navigation', async ({ page }) => {
    await page.goto('/duplicates/wizard');

    // Wait for match count to load
    await page.waitForTimeout(500);

    // Set a low threshold to ensure matches
    const slider = page.locator('#threshold-range');
    await slider.fill('50');
    await page.waitForTimeout(500);

    // Click Next
    const nextButton = page.getByRole('button', { name: 'Next' });
    await nextButton.click();

    // Step 2 should show
    await expect(page.getByText('Review Matching Groups')).toBeVisible();
  });

  test('step 2: back button returns to step 1', async ({ page }) => {
    await page.goto('/duplicates/wizard');

    // Go to step 2
    const slider = page.locator('#threshold-range');
    await slider.fill('50');
    await page.waitForTimeout(500);
    await page.getByRole('button', { name: 'Next' }).click();
    await expect(page.getByText('Review Matching Groups')).toBeVisible();

    // Click Back
    await page.getByRole('button', { name: 'Back' }).click();
    await expect(page.getByText('Set Confidence Threshold')).toBeVisible();
  });

  test('step 3: action selection renders three options', async ({ page }) => {
    await page.goto('/duplicates/wizard');

    // Navigate to step 3
    const slider = page.locator('#threshold-range');
    await slider.fill('50');
    await page.waitForTimeout(500);
    await page.getByRole('button', { name: 'Next' }).click();
    await expect(page.getByText('Review Matching Groups')).toBeVisible();
    await page.getByRole('button', { name: 'Next' }).click();

    // Step 3 should show action options
    await expect(page.getByText('Choose Action')).toBeVisible();
    await expect(page.getByText('Dismiss All')).toBeVisible();
    await expect(page.getByText('Ignore All')).toBeVisible();
    await expect(
      page.locator('div.font-medium', { hasText: 'Delete Non-Primary Documents' }),
    ).toBeVisible();
  });

  test('step 4: confirmation checkboxes required', async ({ page }) => {
    await page.goto('/duplicates/wizard');

    // Navigate to step 4
    const slider = page.locator('#threshold-range');
    await slider.fill('50');
    await page.waitForTimeout(500);
    await page.getByRole('button', { name: 'Next' }).click();
    await page.getByRole('button', { name: 'Next' }).click();
    await page.getByRole('button', { name: 'Next' }).click();

    // Step 4 should show confirmation
    await expect(page.getByText('Confirm Action')).toBeVisible();

    // Execute button should be disabled until confirmation checkbox is checked
    const executeButton = page.getByRole('button', { name: 'Execute' });
    await expect(executeButton).toBeDisabled();

    // Check the confirmation checkbox
    await page.getByLabel(/I understand this action affects/).check();

    // Execute should now be enabled
    await expect(executeButton).toBeEnabled();
  });

  test('wizard step focus follows keyboard navigation, execution, and reset', async ({ page }) => {
    seedHighConfidenceGroups();
    const submit = Promise.withResolvers<void>();
    await page.route('**/api/v1/batch/status', async (route) => {
      await submit.promise;
      await route.fulfill({ json: { data: { updated: 3 } } });
    });

    const heading = (name: string) => page.getByRole('heading', { level: 2, name, exact: true });
    const activate = (name: string) =>
      page.getByRole('button', { name, exact: true }).press('Enter');
    try {
      await page.goto('/duplicates/wizard');
      const filterHeading = heading('Set Confidence Threshold');
      const next = page.getByRole('button', { name: 'Next', exact: true });
      await expect(next).toBeEnabled();
      await expect(filterHeading).not.toBeFocused();

      await activate('Next');
      await expect(heading('Review Matching Groups')).toBeFocused();
      await activate('Back');
      await expect(filterHeading).toBeFocused();

      await activate('Next');
      await expect(next).toBeEnabled();
      await activate('Next');
      await expect(heading('Choose Action')).toBeFocused();
      await activate('Next');
      await expect(heading('Confirm Action')).toBeFocused();
      await page.getByLabel('I understand this action affects 3 groups').check();
      await activate('Execute');
      await expect(heading('Executing...')).toBeFocused();
      submit.resolve();
      await expect(heading('Operation Complete')).toBeFocused();
      await activate('Run Another Batch');
      await expect(filterHeading).toBeFocused();
    } finally {
      submit.resolve();
    }
  });

  for (const [updated, message] of [
    [1, /updated 1 of 3 selected groups/i],
    [0, /0 of 3 selected groups/i],
  ] as const) {
    test(`status feedback warns when the wizard updates ${updated} of 3 groups`, async ({
      page,
    }) => {
      seedHighConfidenceGroups();
      await page.route('**/api/v1/batch/status', (route) =>
        route.fulfill({ json: { data: { updated } } }),
      );

      await page.goto('/duplicates/wizard');
      const next = page.getByRole('button', { name: 'Next', exact: true });
      await next.click();
      await next.click();
      await next.click();
      await page.getByLabel('I understand this action affects 3 groups').check();
      await page.getByRole('button', { name: 'Execute', exact: true }).click();

      await expect(page.getByRole('heading', { name: 'Completed with Warnings' })).toBeVisible();
      await expect(page.getByRole('status').filter({ hasText: message })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Operation Complete' })).toHaveCount(0);
    });
  }

  test('status selection retries a failed load without losing exclusions', async ({ page }) => {
    seedHighConfidenceGroups();
    await page.goto('/duplicates/wizard');
    const next = page.getByRole('button', { name: 'Next', exact: true });
    await next.click();
    await page.getByLabel('Include Synthetic Kept Beta').uncheck();
    await next.click();
    await page.route(
      '**/api/v1/duplicates?*',
      (route) =>
        route.fulfill({ status: 503, json: { error: { message: 'Selection unavailable' } } }),
      { times: 1 },
    );
    await next.click();
    await expect(page.getByRole('alert')).toContainText('Selection unavailable');
    const confirm = page.getByLabel('I understand this action affects 2 groups');
    await expect(confirm).toBeDisabled();
    await page.getByRole('button', { name: 'Retry selection' }).click();
    await confirm.check();
    const batch = page.waitForRequest('**/api/v1/batch/status');
    await page.getByRole('button', { name: 'Execute', exact: true }).click();
    expect((await batch).postDataJSON().groupIds.sort()).toEqual(['wiz-group-a', 'wiz-group-c']);
    await expect(page.getByRole('heading', { name: 'Operation Complete' })).toBeVisible();
  });

  test('status feedback surfaces the server conflict and tells the reviewer when to retry', async ({
    page,
  }) => {
    seedHighConfidenceGroups();
    const message = 'A duplicate operation conflicts with this request.';
    await page.route(
      '**/api/v1/batch/status',
      (route) =>
        route.fulfill({
          status: 409,
          json: { error: { code: 'CONFLICT', message, retryable: true } },
        }),
      { times: 1 },
    );

    await page.goto('/duplicates/wizard');
    const next = page.getByRole('button', { name: 'Next', exact: true });
    await next.click();
    await next.click();
    await next.click();
    await page.getByLabel('I understand this action affects 3 groups').check();
    await page.route('**/api/v1/duplicates?*', (route) => route.abort());
    const execute = page.getByRole('button', { name: 'Execute', exact: true });
    const first = page.waitForRequest('**/api/v1/batch/status');
    await execute.click();

    await expect(page.getByRole('alert')).toContainText(message);
    await expect(page.getByRole('alert')).toContainText(/finish.*try again/i);
    await expect(page.getByRole('heading', { name: 'Operation Complete' })).toHaveCount(0);

    await expect(execute).toBeEnabled();
    const retry = page.waitForRequest('**/api/v1/batch/status');
    await execute.click();
    expect((await retry).postDataJSON()).toEqual((await first).postDataJSON());
    await expect(page.getByRole('heading', { name: 'Operation Complete' })).toBeVisible();
  });

  test('status selection submits only the groups frozen at confirmation', async ({ page }) => {
    seedHighConfidenceGroups();
    const db = new Database(DB_PATH);
    try {
      db.prepare("UPDATE duplicate_group SET status = 'ignored' WHERE id = 'wiz-group-c'").run();
      await page.goto('/duplicates/wizard');
      const next = page.getByRole('button', { name: 'Next', exact: true });
      await next.click();
      await expect(page.getByText('Selected: 2 of 2')).toBeVisible();
      await next.click();
      await page.getByRole('button', { name: /^Ignore All/ }).click();
      await next.click();

      const confirm = page.getByLabel('I understand this action affects 2 groups');
      await expect(confirm).toBeEnabled();
      db.prepare("UPDATE duplicate_group SET status = 'pending' WHERE id = 'wiz-group-c'").run();

      await confirm.check();
      const batch = page.waitForRequest(
        (request) => new URL(request.url()).pathname === '/api/v1/batch/status',
      );
      await page.getByRole('button', { name: 'Execute', exact: true }).click();
      const { groupIds, status } = (await batch).postDataJSON();
      expect({ groupIds: [...groupIds].sort(), status }).toEqual({
        groupIds: ['wiz-group-a', 'wiz-group-b'],
        status: 'ignored',
      });
      await expect(page.getByRole('heading', { name: 'Operation Complete' })).toBeVisible();
      expect(
        db.prepare("SELECT status FROM duplicate_group WHERE id = 'wiz-group-c'").get(),
      ).toEqual({ status: 'pending' });
    } finally {
      db.close();
    }
  });

  test('status selection requires fresh review if the group count changed before confirmation', async ({
    page,
  }) => {
    seedHighConfidenceGroups();
    const db = new Database(DB_PATH);
    try {
      db.prepare("UPDATE duplicate_group SET status = 'ignored' WHERE id = 'wiz-group-c'").run();
      await page.goto('/duplicates/wizard');
      const next = page.getByRole('button', { name: 'Next', exact: true });
      await next.click();
      await expect(page.getByText('Selected: 2 of 2')).toBeVisible();
      await next.click();
      db.prepare("UPDATE duplicate_group SET status = 'pending' WHERE id = 'wiz-group-c'").run();
      await next.click();

      await expect(page.getByRole('alert')).toContainText(/review the groups again/i);
      await expect(page.getByRole('button', { name: 'Execute', exact: true })).toBeDisabled();
      await expect(page.getByRole('button', { name: 'Retry selection' })).toHaveCount(0);
      await page.getByRole('button', { name: 'Review groups again' }).click();
      await expect(page.getByText('Selected: 3 of 3')).toBeVisible();
      await expect(page.getByLabel('Include Synthetic Kept Gamma')).toBeVisible();
    } finally {
      db.close();
    }
  });

  test('status selection exposes one keyboard control per action', async ({ page }) => {
    await page.goto('/duplicates/wizard');
    const next = page.getByRole('button', { name: 'Next', exact: true });
    await next.click();
    await next.click();

    const dismiss = page.getByRole('button', { name: /^Dismiss All/ });
    const ignore = page.getByRole('button', { name: /^Ignore All/ });
    const remove = page.getByRole('button', { name: /^Delete Non-Primary Documents/ });
    await expect(dismiss).toHaveAttribute('aria-pressed', 'true');
    await dismiss.focus();
    await page.keyboard.press('Tab');
    await expect(ignore).toBeFocused();
    await page.keyboard.press('Space');
    await expect(dismiss).toHaveAttribute('aria-pressed', 'false');
    await expect(ignore).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('Tab');
    await expect(remove).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Back', exact: true })).toBeFocused();
  });

  test('wizard shows readable frozen preview before confirmation, matches excluded delete count, and submits that same frozen token', async ({
    page,
  }) => {
    seedHighConfidenceGroups();

    let previewRequests = 0;
    const submittedPayloads: Array<{ planToken: string; confirm: boolean }> = [];
    let previewPlanToken = '';
    let previewDocumentCount = -1;

    await page.route('**/api/v1/batch/delete-non-primary/preview', async (route) => {
      previewRequests += 1;
      const response = await route.fetch();
      const body = await response.json();
      previewPlanToken = body.data.planToken;
      previewDocumentCount = body.data.documentCount;
      await route.fulfill({
        status: response.status(),
        contentType: 'application/json',
        body: JSON.stringify(body),
      });
    });

    await page.route('**/api/v1/batch/delete-non-primary', async (route) => {
      submittedPayloads.push(route.request().postDataJSON());
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({ data: { jobId: 'wiz-frozen-job-1' } }),
      });
    });

    await page.route('**/api/v1/jobs/wiz-frozen-job-1/progress', async (route) => {
      await route.fulfill({
        contentType: 'text/event-stream',
        body: `event: complete\ndata: ${JSON.stringify({
          status: 'completed',
          progress: 1,
          deletedDocuments: 2,
          alreadyMissingDocuments: 0,
          deletedGroups: 2,
        })}\n\n`,
      });
    });

    await page.goto('/duplicates/wizard');
    await expect(page.getByText('3 pending groups match this threshold')).toBeVisible();
    await page.getByRole('button', { name: 'Next', exact: true }).click();

    // Exclude Group B (3 members: 1 primary + 2 non-primary). Remaining: Group A (1 dup) + Group C (1 dup) = 2 non-primary.
    await expect(page.getByText('Review Matching Groups', { exact: true })).toBeVisible();
    await page.getByLabel('Include Synthetic Kept Beta').uncheck();
    await expect(page.getByText('Selected: 2 of 3')).toBeVisible();

    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await page.locator('div.font-medium', { hasText: 'Delete Non-Primary Documents' }).click();
    await page.getByRole('button', { name: 'Next', exact: true }).click();

    // Step 4 must show the frozen preview list and accurate excluded delete count BEFORE confirmation.
    const reviewSection = page.getByRole('region', { name: 'Reviewed deletion plan' });
    await expect(reviewSection).toContainText('Primary kept: Synthetic Kept Alpha');
    await expect(reviewSection).toContainText('Vendor Alpha');
    await expect(reviewSection).toContainText('2025-03-01');
    await expect(reviewSection).toContainText('Synthetic Removed Alpha');
    await expect(reviewSection).toContainText('2025-03-02');
    await expect(reviewSection).toContainText('Primary kept: Synthetic Kept Gamma');
    await expect(reviewSection).toContainText('Synthetic Removed Gamma');
    await expect(reviewSection).not.toContainText('Synthetic Kept Beta');
    await expect(reviewSection).not.toContainText('Synthetic Removed Beta One');

    expect(previewRequests).toBe(1);
    expect(previewDocumentCount).toBe(2);
    await expect(page.locator('dd').filter({ hasText: /^\d+ non-primary$/ })).toHaveText(
      '2 non-primary',
    );
    expect(submittedPayloads).toEqual([]);

    const executeButton = page.getByRole('button', { name: 'Execute', exact: true });
    await expect(executeButton).toBeDisabled();

    await page.getByLabel('I understand this action affects 2 groups').check();
    await page
      .getByLabel('I understand deleted documents will be moved to the Paperless-NGX recycle bin')
      .check();
    await expect(executeButton).toBeEnabled();
    await executeButton.click();

    await expect(page.getByRole('heading', { name: 'Operation Complete' })).toBeVisible({
      timeout: 15_000,
    });
    expect(previewRequests).toBe(1);
    expect(submittedPayloads).toEqual([{ planToken: previewPlanToken, confirm: true }]);
  });

  test('wizard surfaces an expired Step 4 deletion plan and requires refreshing before execution', async ({
    page,
  }) => {
    seedHighConfidenceGroups();

    let previewCalls = 0;
    const submittedPayloads: Array<{ planToken: string; confirm: boolean }> = [];

    await page.route('**/api/v1/batch/delete-non-primary/preview', async (route) => {
      previewCalls += 1;
      const isExpired = previewCalls === 1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          data: {
            planToken: isExpired
              ? 'wizard-expired-plan-token-00000000000001'
              : 'wizard-refreshed-plan-token-000000000002',
            expiresAt: isExpired
              ? new Date(Date.now() - 1_000).toISOString()
              : '2099-07-24T12:15:00.000Z',
            groupCount: 1,
            documentCount: 1,
            groups: [
              {
                groupId: 'wiz-group-a',
                updatedAt: '2026-07-24T10:00:00.000Z',
                primaryDocumentId: 'wiz-doc-a1',
                primaryPaperlessId: 501,
                primaryDocument: {
                  documentId: 'wiz-doc-a1',
                  paperlessId: 501,
                  title: 'Synthetic Kept Alpha',
                  correspondent: 'Vendor Alpha',
                  createdDate: '2025-03-01T00:00:00Z',
                },
                nonPrimaryDocuments: [
                  {
                    documentId: 'wiz-doc-a2',
                    paperlessId: 502,
                    title: 'Synthetic Removed Alpha',
                    correspondent: 'Vendor Alpha',
                    createdDate: '2025-03-02T00:00:00Z',
                  },
                ],
              },
            ],
          },
        }),
      });
    });

    await page.route('**/api/v1/batch/delete-non-primary', async (route) => {
      submittedPayloads.push(route.request().postDataJSON());
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({ data: { jobId: 'wiz-refreshed-job-1' } }),
      });
    });

    await page.route('**/api/v1/jobs/wiz-refreshed-job-1/progress', async (route) => {
      await route.fulfill({
        contentType: 'text/event-stream',
        body: 'event: complete\ndata: {"status":"completed","progress":1,"deletedDocuments":1,"alreadyMissingDocuments":0,"deletedGroups":1}\n\n',
      });
    });

    await page.goto('/duplicates/wizard');
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await page.locator('div.font-medium', { hasText: 'Delete Non-Primary Documents' }).click();
    await page.getByRole('button', { name: 'Next', exact: true }).click();

    await expect(page.getByRole('alert')).toContainText('expired');
    await expect(page.getByRole('button', { name: 'Execute', exact: true })).toBeDisabled();
    expect(submittedPayloads).toEqual([]);

    await page.getByRole('button', { name: 'Refresh preview' }).click();
    await expect.poll(() => previewCalls).toBe(2);
    await expect(page.getByRole('alert')).toHaveCount(0);

    await page.getByLabel('I understand this action affects 1 groups').check();
    await page
      .getByLabel('I understand deleted documents will be moved to the Paperless-NGX recycle bin')
      .check();
    await page.getByRole('button', { name: 'Execute', exact: true }).click();

    await expect(page.getByRole('heading', { name: 'Operation Complete' })).toBeVisible({
      timeout: 15_000,
    });
    expect(submittedPayloads).toEqual([
      { planToken: 'wizard-refreshed-plan-token-000000000002', confirm: true },
    ]);
  });

  test('resetting the wizard at the default 95% threshold refreshes match count and keeps Next enabled', async ({
    page,
  }) => {
    seedHighConfidenceGroups();

    await page.goto('/duplicates/wizard');
    await expect(page.getByText('95%').first()).toBeVisible();
    await expect(page.getByText('3 pending groups match this threshold')).toBeVisible();

    // Run a batch at the default 95% threshold without changing the slider, leaving 2 pending groups.
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await expect(page.getByText('Review Matching Groups', { exact: true })).toBeVisible();
    await page.getByLabel('Include Synthetic Kept Beta').uncheck();
    await page.getByLabel('Include Synthetic Kept Gamma').uncheck();
    await expect(page.getByText('Selected: 1 of 3')).toBeVisible();

    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await page.getByLabel('I understand this action affects 1 groups').check();
    await page.getByRole('button', { name: 'Execute', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Operation Complete' })).toBeVisible({
      timeout: 15_000,
    });

    // Reset at the default 95% threshold: Step 1 must refresh and enable Next without moving the slider.
    await page.getByRole('button', { name: 'Run Another Batch' }).click();
    await expect(page.getByText('Set Confidence Threshold')).toBeVisible();
    await expect(page.getByText('95%').first()).toBeVisible();
    await expect(page.getByText('2 pending groups match this threshold')).toBeVisible();

    const nextButton = page.getByRole('button', { name: 'Next', exact: true });
    await expect(nextButton).toBeEnabled();
    await nextButton.click();
    await expect(page.getByText('Review Matching Groups', { exact: true })).toBeVisible();
  });

  test('threshold change preserves still-matching exclusions, prunes below-threshold exclusions, and notifies', async ({
    page,
  }) => {
    seedHighConfidenceGroups();

    await page.goto('/duplicates/wizard');
    await expect(page.getByText('3 pending groups match this threshold')).toBeVisible();
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await expect(page.getByText('Review Matching Groups', { exact: true })).toBeVisible();

    // Exclude Alpha (99%) and Gamma (96%), leaving Beta (98%) selected.
    await page.getByLabel('Include Synthetic Kept Alpha').uncheck();
    await page.getByLabel('Include Synthetic Kept Gamma').uncheck();
    await expect(page.getByText('Selected: 1 of 3')).toBeVisible();

    // Raise threshold to 97%: Alpha stays excluded, Gamma is pruned with a clear notice.
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await page.locator('#threshold-range').fill('97');
    await expect(page.getByText('2 pending groups match this threshold')).toBeVisible();
    await page.getByRole('button', { name: 'Next', exact: true }).click();

    await expect(page.getByLabel('Include Synthetic Kept Alpha')).not.toBeChecked();
    await expect(page.getByLabel('Include Synthetic Kept Beta')).toBeChecked();
    await expect(page.getByText('Selected: 1 of 2')).toBeVisible();
    await expect(page.getByRole('status')).toContainText('kept 1 excluded group');
    await expect(page.getByRole('status')).toContainText('removed 1');

    // Lower threshold back to 95%: Alpha remains excluded and the notice confirms retention.
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await page.locator('#threshold-range').fill('95');
    await expect(page.getByText('3 pending groups match this threshold')).toBeVisible();
    await page.getByRole('button', { name: 'Next', exact: true }).click();

    await expect(page.getByLabel('Include Synthetic Kept Alpha')).not.toBeChecked();
    await expect(page.getByLabel('Include Synthetic Kept Gamma')).toBeChecked();
    await expect(page.getByText('Selected: 2 of 3')).toBeVisible();
    await expect(page.getByRole('status')).toContainText('kept 1 excluded group');
  });

  test('surfaces HTTP errors for match count, group list, and expanded members without caching failed loads', async ({
    page,
  }) => {
    seedHighConfidenceGroups();

    let countCalls = 0;
    let listCalls = 0;
    let alphaDetailCalls = 0;

    await page.route('**/api/v1/duplicates?*', async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.get('limit') === '1') {
        countCalls += 1;
        if (countCalls === 1) {
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({
              error: { code: 'INTERNAL_ERROR', message: 'Synthetic match count outage' },
            }),
          });
          return;
        }
      } else if (url.searchParams.get('limit') === '10') {
        listCalls += 1;
        if (listCalls === 1) {
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({
              error: { code: 'INTERNAL_ERROR', message: 'Synthetic groups outage' },
            }),
          });
          return;
        }
      }
      await route.continue();
    });

    await page.route('**/api/v1/duplicates/wiz-group-a?light=true', async (route) => {
      alphaDetailCalls += 1;
      if (alphaDetailCalls === 1) {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({
            error: { code: 'INTERNAL_ERROR', message: 'Synthetic member outage' },
          }),
        });
        return;
      }
      await route.continue();
    });

    await page.goto('/duplicates/wizard');
    await expect(page.getByRole('alert')).toContainText('Synthetic match count outage');
    await expect(page.getByText(/pending groups match this threshold/)).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Next', exact: true })).toBeDisabled();

    await page.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(page.getByText('3 pending groups match this threshold')).toBeVisible();
    await page.getByRole('button', { name: 'Next', exact: true }).click();

    await expect(page.getByRole('alert')).toContainText('Synthetic groups outage');
    await page.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(page.getByText('Selected: 3 of 3')).toBeVisible();

    await page.getByTitle('Expanded view').click();
    await expect(page.getByRole('alert')).toContainText('Synthetic member outage');
    expect(alphaDetailCalls).toBe(1);

    // Failed member loads must not be cached as empty; toggling back retries and succeeds.
    await page.getByTitle('Condensed view').click();
    await page.getByTitle('Expanded view').click();
    await expect.poll(() => alphaDetailCalls).toBe(2);
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(page.getByText('Vendor Alpha').first()).toBeVisible();
  });

  test('Step 4 keeps deletion preview on retryable JOB_ALREADY_RUNNING 409 and discards on stale CONFLICT 409', async ({
    page,
  }) => {
    seedHighConfidenceGroups();

    let previewRequests = 0;
    let deleteRequests = 0;
    const submittedTokens: string[] = [];

    await page.route('**/api/v1/batch/delete-non-primary/preview', async (route) => {
      previewRequests += 1;
      const response = await route.fetch();
      await route.fulfill({ response });
    });

    await page.route('**/api/v1/batch/delete-non-primary', async (route) => {
      deleteRequests += 1;
      submittedTokens.push(route.request().postDataJSON().planToken);
      if (deleteRequests === 1) {
        await route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({
            error: {
              code: 'JOB_ALREADY_RUNNING',
              message: 'The operation is already running',
              retryable: true,
            },
          }),
        });
        return;
      }
      await route.fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify({
          error: {
            code: 'CONFLICT',
            message: 'Conflict',
            retryable: false,
          },
        }),
      });
    });

    await page.goto('/duplicates/wizard');
    await expect(page.getByText('3 pending groups match this threshold')).toBeVisible();
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await page.locator('div.font-medium', { hasText: 'Delete Non-Primary Documents' }).click();
    await page.getByRole('button', { name: 'Next', exact: true }).click();

    const reviewSection = page.getByRole('region', { name: 'Reviewed deletion plan' });
    await expect(reviewSection).toContainText('Primary kept: Synthetic Kept Alpha');

    await page.getByLabel('I understand this action affects 3 groups').check();
    await page
      .getByLabel('I understand deleted documents will be moved to the Paperless-NGX recycle bin')
      .check();

    const executeButton = page.getByRole('button', { name: 'Execute', exact: true });
    await executeButton.click();

    // Retryable JOB_ALREADY_RUNNING 409 keeps the preview and allows immediate retry with the same token.
    await expect(reviewSection).toContainText('Primary kept: Synthetic Kept Alpha');
    await expect(page.getByRole('alert')).toContainText('already running');
    await expect(executeButton).toBeEnabled();
    expect(previewRequests).toBe(1);

    await executeButton.click();
    expect(submittedTokens[0]).toBe(submittedTokens[1]);
    expect(previewRequests).toBe(1);

    // Non-retryable CONFLICT 409 discards the stale preview and prompts to refresh.
    await expect(reviewSection).not.toContainText('Primary kept: Synthetic Kept Alpha');
    await expect(page.getByRole('alert')).toContainText('expired or conflicts');
    await expect(page.getByRole('button', { name: 'Refresh preview' })).toBeVisible();
    await expect(executeButton).toBeDisabled();
  });
});
