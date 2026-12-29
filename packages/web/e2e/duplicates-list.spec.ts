import Database from 'better-sqlite3';
import type { Route } from '@playwright/test';

import { test, expect } from './fixtures/test-app';
import { DB_PATH } from './fixtures/test-app';

function seedCursorInbox(): void {
  const db = new Database(DB_PATH);
  const insertDocument = db.prepare(`
    INSERT INTO document (
      id, paperless_id, title, correspondent, processing_status, synced_at
    ) VALUES (?, ?, ?, 'Alice Corp', 'completed', ?)
  `);
  const insertGroup = db.prepare(`
    INSERT INTO duplicate_group (
      id, confidence_score, algorithm_version, status, created_at, updated_at
    ) VALUES (?, ?, 'v1', ?, ?, ?)
  `);
  const insertMember = db.prepare(`
    INSERT INTO duplicate_member (id, group_id, document_id, is_primary)
    VALUES (?, ?, ?, 1)
  `);
  const insertAll = db.transaction(() => {
    for (let index = 0; index < 5; index++) {
      const documentId = `cursor-doc-${index}`;
      const groupId = `cursor-group-${index}`;
      const createdAt = `2024-03-${String(10 + index).padStart(2, '0')}T00:00:00Z`;
      insertDocument.run(documentId, 10_000 + index, `Cursor Pending ${index}`, createdAt);
      insertGroup.run(groupId, 0.99 - index / 1_000, 'pending', createdAt, createdAt);
      insertMember.run(`cursor-member-${index}`, groupId, documentId);
    }

    const ignoredAt = '2024-04-01T00:00:00Z';
    insertDocument.run('cursor-doc-ignored', 10_100, 'Cursor Ignored', ignoredAt);
    insertGroup.run('cursor-group-ignored', 1, 'ignored', ignoredAt, ignoredAt);
    insertMember.run('cursor-member-ignored', 'cursor-group-ignored', 'cursor-doc-ignored');
  });

  insertAll();
  db.close();
}

test.describe('Duplicates List Page', () => {
  test.beforeEach(async ({ seedDB }) => {
    seedDB();
  });

  test.afterEach(async ({ clearDB }) => {
    clearDB();
  });

  test('page loads and shows title', async ({ page }) => {
    await page.goto('/duplicates');
    await expect(page).toHaveTitle('Duplicates - Paperless NGX Dedupe');
    await expect(page.locator('main h1')).toHaveText('Duplicate Groups');
  });

  test('table renders with seeded duplicate groups', async ({ page }) => {
    await page.goto('/duplicates');

    // Table should be present
    const table = page.locator('table');
    await expect(table).toBeVisible();

    // Should have table headers
    await expect(page.getByRole('columnheader', { name: 'Primary Doc Title' })).toBeVisible();
    await expect(page.getByRole('columnheader', { name: 'Members' })).toBeVisible();
    await expect(page.getByRole('columnheader', { name: 'Confidence' })).toBeVisible();

    // Should have rows for seeded groups
    const rows = table.locator('tbody tr');
    const rowCount = await rows.count();
    expect(rowCount).toBeGreaterThanOrEqual(1);
  });

  test('Tab keeps a duplicate row checkbox clear of the sticky bulk actions', async ({ page }) => {
    seedCursorInbox();
    await page.setViewportSize({ width: 1280, height: 540 });
    await page.goto('/duplicates');
    const table = page.getByRole('table');
    const selectAll = table.getByRole('checkbox', { name: 'Select all groups on this page' });
    await selectAll.check();
    await expect(page.getByRole('region', { name: 'Bulk actions' })).toBeVisible();
    await selectAll.focus();

    await page.keyboard.press('Tab');
    const rowCheckbox = table.getByRole('checkbox', { name: 'Select Cursor Pending 0' });
    await expect(rowCheckbox).toBeFocused();
    await expect
      .poll(() =>
        rowCheckbox.evaluate((element) => {
          const { left, top, width, height } = element.getBoundingClientRect();
          return document.elementFromPoint(left + width / 2, top + height / 2) === element;
        }),
      )
      .toBe(true);
  });

  test('total count badge displays', async ({ page }) => {
    await page.goto('/duplicates');

    // The total count badge is next to the heading
    const badge = page.locator('h1 + span');
    await expect(badge).toBeVisible();
  });

  test('bulk operations wizard link is present', async ({ page }) => {
    await page.goto('/duplicates');

    const wizardLink = page.getByRole('link', { name: 'Bulk Operations Wizard' });
    await expect(wizardLink).toBeVisible();
    await expect(wizardLink).toHaveAttribute('href', '/duplicates/wizard');
  });

  test('status filter dropdown exists', async ({ page }) => {
    await page.goto('/duplicates');
    await page.getByRole('link', { name: 'Use legacy list' }).click();

    const statusFilter = page.locator('#status-filter');
    await expect(statusFilter).toBeVisible();

    // Check filter options exist
    await expect(statusFilter.locator('option[value="all"]')).toHaveText('All');
    await expect(statusFilter.locator('option[value="pending"]')).toHaveText('Pending');
    await expect(statusFilter.locator('option[value="false_positive"]')).toHaveText(
      'False Positive',
    );
    await expect(statusFilter.locator('option[value="ignored"]')).toHaveText('Ignored');
    // "Deleted" is no longer in the dropdown — controlled by "Show deleted" toggle instead
    await expect(statusFilter.locator('option[value="deleted"]')).toHaveCount(0);
  });

  test('sort controls exist', async ({ page }) => {
    await page.goto('/duplicates');
    await page.getByRole('link', { name: 'Use legacy list' }).click();

    const sortSelect = page.locator('#sort-by');
    await expect(sortSelect).toBeVisible();
    await expect(sortSelect.locator('option[value="confidence"]')).toHaveText('Confidence');
    await expect(sortSelect.locator('option[value="created_at"]')).toHaveText('Created');
    await expect(sortSelect.locator('option[value="member_count"]')).toHaveText('Members');

    await page.getByRole('button', { name: 'Sort order: descending' }).click();
    await expect(page.getByRole('button', { name: 'Sort order: ascending' })).toBeVisible();
    await expect(page).toHaveURL((url) => url.searchParams.get('sortOrder') === 'asc');
  });

  test('confidence filter inputs exist', async ({ page }) => {
    await page.goto('/duplicates');

    await expect(page.locator('#min-confidence')).toBeVisible();
    await expect(page.locator('#max-confidence')).toBeVisible();
  });

  test('checkbox selection works', async ({ page }) => {
    await page.goto('/duplicates');

    // Click first row checkbox
    const firstCheckbox = page.locator('tbody tr').first().locator('input[type="checkbox"]');
    await firstCheckbox.check();

    // Bulk action bar should appear
    await expect(page.getByText('1 selected')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Not Duplicates' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Keep All' })).toBeVisible();

    // Uncheck
    await firstCheckbox.uncheck();
    await expect(page.getByText('1 selected')).not.toBeVisible();
  });

  test('select all checkbox works', async ({ page }) => {
    await page.goto('/duplicates');

    // Click select all checkbox in header
    const selectAllCheckbox = page.locator('thead input[type="checkbox"]');
    await selectAllCheckbox.check();

    // Bulk action bar should show correct count
    await expect(page.getByText(/\d+ selected/)).toBeVisible();
  });

  test('row click navigates to detail page', async ({ page }) => {
    await page.goto('/duplicates');

    const firstRow = page.locator('tbody tr').first();
    await firstRow.getByRole('link').click();

    // Should navigate to the detail page
    await expect(page).toHaveURL(/\/duplicates\/[a-zA-Z0-9_-]+$/);
  });

  test('empty state when no duplicates', async ({ page, clearDB }) => {
    clearDB();
    await page.goto('/duplicates');

    await expect(page.getByText('No duplicates found yet')).toBeVisible();
  });

  test('pagination controls render when data exists', async ({ page }) => {
    await page.goto('/duplicates');

    await expect(page.getByText(/\d+ on this page · \d+ in this queue/)).toBeVisible();
  });

  test('next page preserves the cursor inbox queue and correspondent filter', async ({ page }) => {
    seedCursorInbox();
    await page.goto('/duplicates?queue=high-confidence&correspondent=Alice%20Corp&limit=2');

    const rows = page.locator('tbody tr');
    await expect(rows).toHaveCount(2);
    await expect(page.getByText('Cursor Ignored')).toHaveCount(0);
    const firstPageTitles = await rows.locator('td:nth-child(2)').allTextContents();

    await page.getByRole('link', { name: 'Next' }).click();

    await expect(page).toHaveURL((url) => {
      expect(url.searchParams.get('queue')).toBe('high-confidence');
      expect(url.searchParams.get('correspondent')).toBe('Alice Corp');
      expect(url.searchParams.get('limit')).toBe('2');
      expect(url.searchParams.get('cursor')).toBeTruthy();
      expect(url.searchParams.has('offset')).toBe(false);
      return true;
    });
    await expect(rows).toHaveCount(2);
    await expect(page.getByText('Cursor Ignored')).toHaveCount(0);
    const secondPageTitles = await rows.locator('td:nth-child(2)').allTextContents();
    expect(secondPageTitles).not.toEqual(firstPageTitles);
    await expect(rows.locator('td:nth-child(5)')).toHaveText(['pending', 'pending']);
  });

  test('inbox confidence change from page two restarts the same inbox at page one', async ({
    page,
  }) => {
    seedCursorInbox();
    await page.goto('/duplicates?queue=high-confidence&correspondent=Alice%20Corp&limit=2');

    const rows = page.locator('tbody tr');
    await expect(rows).toHaveCount(2);
    const firstPageTitles = await rows.locator('td:nth-child(2)').allTextContents();

    await page.getByRole('link', { name: 'Next' }).click();
    await expect(page).toHaveURL((url) => Boolean(url.searchParams.get('cursor')));
    const secondPageTitles = await rows.locator('td:nth-child(2)').allTextContents();
    expect(secondPageTitles).not.toEqual(firstPageTitles);

    const firstCheckbox = rows.first().locator('input[type="checkbox"]');
    await firstCheckbox.check();
    await expect(page.getByText('1 selected')).toBeVisible();
    await firstCheckbox.uncheck();

    const confidenceNavigation = page.waitForURL(
      (url) =>
        url.searchParams.get('queue') === 'high-confidence' &&
        url.searchParams.get('correspondent') === 'Alice Corp' &&
        url.searchParams.get('minConfidence') === '0.98' &&
        !url.searchParams.has('cursor') &&
        !url.searchParams.has('offset'),
    );
    await page.locator('#min-confidence').fill('98');
    await page.locator('#min-confidence').blur();
    await confidenceNavigation;

    await expect(page).toHaveURL((url) => {
      expect(url.searchParams.get('queue')).toBe('high-confidence');
      expect(url.searchParams.get('correspondent')).toBe('Alice Corp');
      expect(url.searchParams.get('limit')).toBe('2');
      expect(url.searchParams.get('minConfidence')).toBe('0.98');
      expect(url.searchParams.has('cursor')).toBe(false);
      expect(url.searchParams.has('offset')).toBe(false);
      return true;
    });
    await expect(rows).toHaveCount(2);
    expect(await rows.locator('td:nth-child(2)').allTextContents()).toEqual(firstPageTitles);
    await expect(rows.locator('td:nth-child(5)')).toHaveText(['pending', 'pending']);
  });

  test('legacy status and sort changes from inbox page two restart in legacy mode', async ({
    page,
  }) => {
    seedCursorInbox();
    await page.goto('/duplicates?queue=high-confidence&correspondent=Alice%20Corp&limit=2');

    const rows = page.locator('tbody tr');
    await expect(rows).toHaveCount(2);
    const firstPageTitles = await rows.locator('td:nth-child(2)').allTextContents();

    await page.getByRole('link', { name: 'Next' }).click();
    await expect(page).toHaveURL((url) => Boolean(url.searchParams.get('cursor')));

    const firstCheckbox = rows.first().locator('input[type="checkbox"]');
    await firstCheckbox.check();
    await expect(page.getByText('1 selected')).toBeVisible();
    await firstCheckbox.uncheck();

    await Promise.all([
      page.waitForURL((url) => url.searchParams.get('status') === 'pending'),
      page.getByRole('link', { name: 'Use legacy list' }).click(),
    ]);

    const legacyUrl = new URL(page.url());
    expect(legacyUrl.searchParams.get('status')).toBe('pending');
    expect(legacyUrl.searchParams.get('limit')).toBe('2');
    expect(legacyUrl.searchParams.has('queue')).toBe(false);
    expect(legacyUrl.searchParams.has('correspondent')).toBe(false);
    expect(legacyUrl.searchParams.has('cursor')).toBe(false);
    expect(legacyUrl.searchParams.has('offset')).toBe(false);
    await expect(rows).toHaveCount(2);
    expect(await rows.locator('td:nth-child(2)').allTextContents()).toEqual(firstPageTitles);
    await expect(rows.locator('td:nth-child(5)')).toHaveText(['pending', 'pending']);

    await Promise.all([
      page.waitForURL(
        (url) =>
          url.searchParams.get('status') === 'pending' &&
          url.searchParams.get('sortBy') === 'created_at' &&
          !url.searchParams.has('queue') &&
          !url.searchParams.has('correspondent') &&
          !url.searchParams.has('cursor') &&
          !url.searchParams.has('offset'),
      ),
      page.locator('#sort-by').selectOption('created_at'),
    ]);

    await expect(rows).toHaveCount(2);
    await expect(rows.locator('td:nth-child(5)')).toHaveText(['pending', 'pending']);
    await expect(page.getByText('Showing 1-2 of 6')).toBeVisible();
  });

  test('legacy next page preserves confidence, status, and sort filters', async ({ page }) => {
    seedCursorInbox();
    await page.goto(
      '/duplicates?minConfidence=0.97&status=pending&sortBy=confidence&sortOrder=desc&limit=2&offset=0',
    );

    const rows = page.locator('tbody tr');
    await expect(rows).toHaveCount(2);
    const firstPageTitles = await rows.locator('td:nth-child(2)').allTextContents();

    await page.getByRole('link', { name: 'Next' }).click();

    await expect(page).toHaveURL((url) => {
      expect(url.searchParams.get('minConfidence')).toBe('0.97');
      expect(url.searchParams.get('status')).toBe('pending');
      expect(url.searchParams.get('sortBy')).toBe('confidence');
      expect(url.searchParams.get('sortOrder')).toBe('desc');
      expect(url.searchParams.get('limit')).toBe('2');
      expect(url.searchParams.get('offset')).toBe('2');
      expect(url.searchParams.has('cursor')).toBe(false);
      return true;
    });
    await expect(rows).toHaveCount(2);
    const secondPageTitles = await rows.locator('td:nth-child(2)').allTextContents();
    expect(secondPageTitles).not.toEqual(firstPageTitles);
    await expect(rows.locator('td:nth-child(5)')).toHaveText(['pending', 'pending']);
  });

  test('page size applies explicitly and stays in the default pending inbox', async ({ page }) => {
    seedCursorInbox();
    await page.goto('/duplicates');

    const rows = page.locator('tbody tr');
    await expect(rows).not.toHaveCount(0);
    await expect(page.getByText('Cursor Ignored')).toHaveCount(0);
    const firstCheckbox = rows.first().locator('input[type="checkbox"]');
    await firstCheckbox.check();
    await expect(page.getByText('1 selected')).toBeVisible();

    const size = page.getByLabel('Groups per page');
    const apply = page.getByRole('button', { name: 'Apply page size' });
    await size.focus();
    await size.selectOption('10');
    await expect(page, 'Choosing a size does not navigate').toHaveURL('/duplicates');
    await expect(firstCheckbox).toBeChecked();
    await expect(size).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(apply).toBeFocused();

    await Promise.all([
      page.waitForURL(
        (url) =>
          url.searchParams.get('queue') === 'pending' && url.searchParams.get('limit') === '10',
      ),
      page.keyboard.press('Enter'),
    ]);

    await expect(page).toHaveURL((url) => {
      expect(url.searchParams.get('queue')).toBe('pending');
      expect(url.searchParams.get('limit')).toBe('10');
      expect(url.searchParams.has('cursor')).toBe(false);
      expect(url.searchParams.has('offset')).toBe(false);
      return true;
    });
    await expect(rows).not.toHaveCount(0);
    await expect(firstCheckbox).not.toBeChecked();
    await expect(page.getByText('Cursor Ignored')).toHaveCount(0);
    const statuses = await rows.locator('td:nth-child(5)').allTextContents();
    expect(statuses.length).toBeGreaterThan(0);
    expect(statuses.every((status) => status === 'pending')).toBe(true);
  });

  test('page size applies explicitly and preserves legacy filters', async ({ page }) => {
    seedCursorInbox();
    await page.goto(
      '/duplicates?minConfidence=0.97&status=pending&sortBy=confidence&sortOrder=desc&limit=2&offset=2',
    );
    const firstCheckbox = page.locator('tbody tr').first().locator('input[type="checkbox"]');
    await firstCheckbox.check();
    await expect(page.getByText('1 selected')).toBeVisible();
    await firstCheckbox.uncheck();

    const beforeApply = page.url();
    await page.getByLabel('Groups per page').selectOption('25');
    await expect(page, 'Choosing a size does not navigate').toHaveURL(beforeApply);
    await Promise.all([
      page.waitForURL(
        (url) =>
          url.searchParams.get('minConfidence') === '0.97' &&
          url.searchParams.get('status') === 'pending' &&
          url.searchParams.get('limit') === '25',
      ),
      page.getByRole('button', { name: 'Apply page size' }).click(),
    ]);

    await expect(page).toHaveURL((url) => {
      expect(url.searchParams.get('minConfidence')).toBe('0.97');
      expect(url.searchParams.get('status')).toBe('pending');
      expect(url.searchParams.get('sortBy')).toBe('confidence');
      expect(url.searchParams.get('sortOrder')).toBe('desc');
      expect(url.searchParams.get('limit')).toBe('25');
      expect(url.searchParams.has('queue')).toBe(false);
      expect(url.searchParams.has('cursor')).toBe(false);
      expect(url.searchParams.has('offset')).toBe(false);
      return true;
    });
    const statuses = await page.locator('tbody tr td:nth-child(5)').allTextContents();
    expect(statuses.length).toBeGreaterThan(0);
    expect(statuses.every((status) => status === 'pending')).toBe(true);
  });

  test('inbox filters persist canonically in the URL and clear stale pagination', async ({
    page,
  }) => {
    seedCursorInbox();
    await page.goto('/duplicates?queue=high-confidence&correspondent=Alice%20Corp&limit=2');

    await Promise.all([
      page.waitForURL(
        (url) =>
          url.searchParams.get('queue') === 'ambiguous' &&
          url.searchParams.get('correspondent') === 'Alice Corp' &&
          !url.searchParams.has('cursor') &&
          !url.searchParams.has('offset'),
      ),
      page.getByLabel('Review queue').selectOption('ambiguous'),
    ]);
    await expect(page).toHaveURL((url) => {
      expect(url.searchParams.get('queue')).toBe('ambiguous');
      expect(url.searchParams.get('correspondent')).toBe('Alice Corp');
      expect(url.searchParams.get('limit')).toBe('2');
      expect(url.searchParams.has('cursor')).toBe(false);
      expect(url.searchParams.has('offset')).toBe(false);
      return true;
    });

    await page.getByLabel('Correspondent').fill('Bob Industries');
    await Promise.all([
      page.waitForURL(
        (url) =>
          url.searchParams.get('queue') === 'ambiguous' &&
          url.searchParams.get('correspondent') === 'Bob Industries' &&
          !url.searchParams.has('cursor') &&
          !url.searchParams.has('offset'),
      ),
      page.getByLabel('Correspondent').press('Enter'),
    ]);
    await expect(page).toHaveURL((url) => {
      expect(url.searchParams.get('queue')).toBe('ambiguous');
      expect(url.searchParams.get('correspondent')).toBe('Bob Industries');
      expect(url.searchParams.has('cursor')).toBe(false);
      expect(url.searchParams.has('offset')).toBe(false);
      return true;
    });
  });

  test('visible keyboard shortcuts navigate to the next page and back', async ({ page }) => {
    seedCursorInbox();
    await page.goto('/duplicates?queue=high-confidence&correspondent=Alice%20Corp&limit=2');

    await expect(page.getByRole('region', { name: 'Keyboard shortcuts' })).toContainText(
      'Next page',
    );
    const firstPageTitles = await page.locator('tbody tr td:nth-child(2)').allTextContents();

    await page.keyboard.press('ArrowRight');
    await expect(page).toHaveURL((url) => Boolean(url.searchParams.get('cursor')));
    await expect(page.getByRole('link', { name: 'Previous' })).toBeVisible();
    expect(await page.locator('tbody tr td:nth-child(2)').allTextContents()).not.toEqual(
      firstPageTitles,
    );

    await page.keyboard.press('ArrowLeft');
    await expect(page).toHaveURL((url) => !url.searchParams.has('cursor'));
    await expect(page.locator('tbody tr td:nth-child(2)')).toHaveText(firstPageTitles);
  });

  test('bulk delete shows the authoritative exact preview before explicit confirmation', async ({
    page,
  }) => {
    let executeRequests = 0;
    await page.route('**/api/v1/batch/delete-non-primary/preview', async (route) => {
      expect(route.request().postDataJSON()).toEqual({ groupIds: [expect.any(String)] });
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          data: {
            planToken: 'opaque-reviewed-plan-token-00000000000001',
            expiresAt: '2099-07-24T12:15:00.000Z',
            groupCount: 1,
            documentCount: 1,
            groups: [
              {
                groupId: 'reviewed-group',
                updatedAt: '2026-07-24T11:00:00.000Z',
                primaryDocumentId: 'document-primary',
                primaryPaperlessId: 101,
                nonPrimaryDocuments: [{ documentId: 'document-duplicate', paperlessId: 202 }],
              },
            ],
          },
        }),
      });
    });
    await page.route('**/api/v1/batch/delete-non-primary', async (route) => {
      executeRequests++;
      expect(route.request().postDataJSON()).toEqual({
        planToken: 'opaque-reviewed-plan-token-00000000000001',
        confirm: true,
      });
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({ data: {} }),
      });
    });

    await page.goto('/duplicates');
    await page.locator('tbody tr').first().locator('input[type="checkbox"]').check();
    await page.getByRole('button', { name: 'Delete Non-Primary' }).click();

    const preview = page.getByRole('dialog', { name: 'Review documents to delete' });
    await expect(preview).toContainText('Paperless document #202');
    await expect(preview).toContainText('Primary kept: Paperless document #101');
    await expect(preview).toContainText('recycle bin');
    expect(executeRequests).toBe(0);

    const deleteButton = preview.getByRole('button', { name: 'Delete 1 document' });
    await expect(deleteButton).toBeDisabled();
    await preview.getByLabel('I reviewed this exact deletion list').check();
    await deleteButton.click();

    await expect(
      page.getByRole('dialog', { name: 'Confirm deletion of reviewed documents' }),
    ).toBeVisible();
    expect(executeRequests).toBe(0);
    await page.getByRole('button', { name: 'Move documents to recycle bin' }).click();
    await expect.poll(() => executeRequests).toBe(1);
  });

  test('bulk preview reports an expired or conflicted review without mutating', async ({
    page,
  }) => {
    let executeRequests = 0;
    await page.route('**/api/v1/batch/delete-non-primary/preview', async (route) => {
      await route.fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify({
          error: { code: 'CONFLICT', message: 'The reviewed selection changed or expired' },
        }),
      });
    });
    await page.route('**/api/v1/batch/delete-non-primary', async (route) => {
      executeRequests++;
      await route.abort();
    });

    await page.goto('/duplicates');
    await page.locator('tbody tr').first().locator('input[type="checkbox"]').check();
    await page.getByRole('button', { name: 'Delete Non-Primary' }).click();

    await expect(page.getByRole('alert')).toContainText('changed or expired');
    expect(executeRequests).toBe(0);
  });

  test('inbox controls and reviewed deletion action remain usable on mobile', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/duplicates');

    await expect(page.getByLabel('Review queue')).toBeVisible();
    await expect(page.getByRole('region', { name: 'Keyboard shortcuts' })).toBeVisible();
    await page.locator('tbody tr').first().locator('input[type="checkbox"]').check();
    await expect(page.getByRole('button', { name: 'Delete Non-Primary' })).toBeVisible();

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(1);
  });

  test('cursor pages use explicit predecessor URLs and truthful page counts', async ({ page }) => {
    seedCursorInbox();
    await page.goto('/duplicates?queue=high-confidence&correspondent=Alice%20Corp&limit=1');

    await expect(page.getByText('1 on this page · 6 in this queue')).toBeVisible();
    const firstUrl = page.url();
    await page.getByRole('link', { name: 'Next' }).click();
    const secondUrl = page.url();
    await page.getByRole('link', { name: 'Next' }).click();
    await expect(page.getByText('1 on this page · 6 in this queue')).toBeVisible();

    const previous = page.getByRole('link', { name: 'Previous' });
    await expect(previous).toHaveAttribute('href', secondUrl.replace('http://localhost:4173', ''));
    await previous.click();
    await expect(page).toHaveURL(secondUrl);
    await page.reload();
    await expect(page.getByRole('link', { name: 'Previous' })).toHaveAttribute(
      'href',
      firstUrl.replace('http://localhost:4173', ''),
    );
  });

  test('a directly opened cursor does not invent a previous page', async ({ page }) => {
    seedCursorInbox();
    await page.goto('/duplicates?queue=high-confidence&correspondent=Alice%20Corp&limit=1');
    await page.getByRole('link', { name: 'Next' }).click();
    const cursorUrl = page.url();

    await page.evaluate(() => sessionStorage.clear());
    await page.goto(cursorUrl);

    await expect(page.getByRole('button', { name: 'Previous' })).toBeDisabled();
    await expect(
      page.getByText('Previous page is unavailable for this direct link.'),
    ).toBeVisible();
  });

  test('a stale slower preview response cannot replace a newer selection', async ({ page }) => {
    seedCursorInbox();
    const pending = new Map<string, Route>();
    await page.route('**/api/v1/batch/delete-non-primary/preview', async (route) => {
      const ids = (route.request().postDataJSON() as { groupIds: string[] }).groupIds;
      pending.set(String(ids.length), route);
    });

    await page.goto('/duplicates?queue=high-confidence&correspondent=Alice%20Corp');
    const checkboxes = page.locator('tbody tr input[type="checkbox"]');
    await checkboxes.nth(0).check();
    await checkboxes.nth(1).check();
    await page.getByRole('button', { name: 'Delete Non-Primary' }).click();
    await expect.poll(() => pending.has('2')).toBe(true);
    await page.getByRole('button', { name: 'Cancel' }).click();

    await checkboxes.nth(1).uncheck();
    await page.getByRole('button', { name: 'Delete Non-Primary' }).click();
    await expect.poll(() => pending.has('1')).toBe(true);

    await pending.get('1')!.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        data: {
          planToken: 'newer-selection-plan-token-000000000001',
          expiresAt: '2099-07-24T12:15:00.000Z',
          groupCount: 1,
          documentCount: 1,
          groups: [
            {
              groupId: 'newer-group',
              primaryPaperlessId: 101,
              nonPrimaryDocuments: [{ documentId: 'newer-document', paperlessId: 202 }],
            },
          ],
        },
      }),
    });
    await expect(page.getByText('Paperless document #202')).toBeVisible();

    await pending
      .get('2')!
      .fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          data: {
            planToken: 'stale-selection-plan-token-000000000001',
            expiresAt: '2099-07-24T12:15:00.000Z',
            groupCount: 2,
            documentCount: 2,
            groups: [
              {
                groupId: 'stale-group-a',
                primaryPaperlessId: 301,
                nonPrimaryDocuments: [{ documentId: 'stale-a', paperlessId: 302 }],
              },
              {
                groupId: 'stale-group-b',
                primaryPaperlessId: 401,
                nonPrimaryDocuments: [{ documentId: 'stale-b', paperlessId: 402 }],
              },
            ],
          },
        }),
      })
      .catch(() => undefined);
    await expect(page.getByText('Paperless document #402')).toHaveCount(0);
    await expect(page.getByText('Paperless document #202')).toBeVisible();
  });

  test('execute conflict discards the plan and double confirmation submits once', async ({
    page,
  }) => {
    let previewRequests = 0;
    let executeRequests = 0;
    await page.route('**/api/v1/batch/delete-non-primary/preview', async (route) => {
      previewRequests++;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          data: {
            planToken: `reviewed-plan-token-${previewRequests}`.padEnd(40, '0'),
            expiresAt: '2099-07-24T12:15:00.000Z',
            groupCount: 1,
            documentCount: 1,
            groups: [
              {
                groupId: 'reviewed-group',
                primaryPaperlessId: 101,
                nonPrimaryDocuments: [{ documentId: 'duplicate', paperlessId: 202 }],
              },
            ],
          },
        }),
      });
    });
    await page.route('**/api/v1/batch/delete-non-primary', async (route) => {
      executeRequests++;
      await new Promise((resolve) => setTimeout(resolve, 100));
      await route.fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify({ error: { message: 'Reviewed plan expired' } }),
      });
    });

    await page.goto('/duplicates');
    await page.locator('tbody tr input[type="checkbox"]').first().check();
    await page.getByRole('button', { name: 'Delete Non-Primary' }).click();
    await page.getByLabel('I reviewed this exact deletion list').check();
    await page.getByRole('button', { name: 'Delete 1 document' }).click();
    await page.getByRole('button', { name: 'Move documents to recycle bin' }).dblclick();

    await expect(page.getByRole('alert')).toContainText('Reviewed plan expired');
    expect(executeRequests).toBe(1);
    await expect(page.getByLabel('I reviewed this exact deletion list')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Review selection again' })).toBeVisible();
    await page.getByRole('button', { name: 'Review selection again' }).click();
    await expect.poll(() => previewRequests).toBe(2);
  });

  test('review modal is truly modal, traps focus, restores focus, and blocks shortcuts', async ({
    page,
  }) => {
    seedCursorInbox();
    await page.goto('/duplicates?queue=high-confidence&correspondent=Alice%20Corp&limit=1');
    const checkbox = page.locator('tbody tr input[type="checkbox"]').first();
    await checkbox.check();
    const openButton = page.getByRole('button', { name: 'Delete Non-Primary' });
    await openButton.focus();
    const originalUrl = page.url();
    await openButton.click();

    const dialog = page.getByRole('dialog', { name: 'Review documents to delete' });
    await expect(dialog).toBeVisible();
    expect(
      await dialog.evaluate((element) => (element as HTMLDialogElement).matches(':modal')),
    ).toBe(true);
    await page.keyboard.press('ArrowRight');
    await expect(page).toHaveURL(originalUrl);
    await page.keyboard.press('Tab');
    expect(
      await page.evaluate(() =>
        document.querySelector('dialog[open]')?.contains(document.activeElement),
      ),
    ).toBe(true);

    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(openButton).toBeFocused();
  });

  test('duplicate titles are real keyboard-operable detail links', async ({ page }) => {
    await page.goto('/duplicates?queue=pending&limit=10');
    const titleLink = page.locator('tbody tr').first().getByRole('link');
    const href = await titleLink.getAttribute('href');
    expect(href).toContain('returnParams=');

    await titleLink.focus();
    await expect(titleLink).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/duplicates\/[a-zA-Z0-9_-]+\?returnParams=/);
  });

  test('group preview restores focus and opens detail with the current inbox filters', async ({
    page,
  }) => {
    seedCursorInbox();
    await page.goto('/duplicates?queue=high-confidence&correspondent=Alice%20Corp&limit=2');
    await page.getByRole('link', { name: 'Next', exact: true }).click();
    await expect(page).toHaveURL(/cursor=/);
    const returnQuery = new URL(page.url()).searchParams.toString();
    const row = page.getByRole('row').nth(1);
    const trigger = row.getByRole('button', { name: /^Preview .* members? in / });
    const detailHref = await row.getByRole('link').getAttribute('href');
    const preview = page.getByRole('dialog');

    await trigger.press('Enter');
    await expect(preview).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(preview).toBeHidden();
    await expect(trigger).toBeFocused();

    await trigger.press('Enter');
    const openDetail = preview.getByRole('link', { name: 'Open Full Detail' });
    await expect(openDetail).toHaveAttribute('href', detailHref!);
    await openDetail.press('Enter');
    await expect(page.getByRole('link', { name: 'Back to Duplicates' })).toHaveAttribute(
      'href',
      `/duplicates?${returnQuery}`,
    );
  });

  test('filter controls describe only the active dataset mode', async ({ page }) => {
    await page.goto('/duplicates');
    await expect(page.getByLabel('Review queue')).toHaveValue('pending');
    await expect(page.locator('#status-filter')).toHaveCount(0);

    await Promise.all([
      page.waitForURL((url) => url.searchParams.get('status') === 'pending'),
      page.getByRole('link', { name: 'Use legacy list' }).click(),
    ]);
    const legacyUrl = new URL(page.url());
    expect(legacyUrl.searchParams.get('status')).toBe('pending');
    expect(legacyUrl.searchParams.has('queue')).toBe(false);
    await expect(page.locator('#status-filter')).toHaveValue('pending');
    await expect(page.getByLabel('Review queue')).toHaveCount(0);
  });

  test('selecting All in the legacy list keeps status=all and shows multiple statuses', async ({
    page,
  }) => {
    const db = new Database(DB_PATH);
    try {
      db.prepare(
        `INSERT INTO document (id, paperless_id, title, processing_status, synced_at)
         VALUES ('fp-doc-1', 20001, 'False Positive Doc 1', 'completed', '2024-01-15T00:00:00Z'),
                ('fp-doc-2', 20002, 'False Positive Doc 2', 'completed', '2024-01-15T00:00:00Z')`,
      ).run();
      db.prepare(
        `INSERT INTO duplicate_group (id, confidence_score, algorithm_version, status, created_at, updated_at)
         VALUES ('fp-group-1', 0.88, 'v1', 'false_positive', '2024-01-15T00:00:00Z', '2024-01-15T00:00:00Z')`,
      ).run();
      db.prepare(
        `INSERT INTO duplicate_member (id, group_id, document_id, is_primary)
         VALUES ('fp-member-1', 'fp-group-1', 'fp-doc-1', 1),
                ('fp-member-2', 'fp-group-1', 'fp-doc-2', 0)`,
      ).run();
    } finally {
      db.close();
    }

    await page.goto('/duplicates');
    await expect(page.getByLabel('Review queue')).toHaveValue('pending');

    await page.getByRole('link', { name: 'Use legacy list' }).click();
    await expect(page).toHaveURL((url) => url.searchParams.get('status') === 'pending');
    await expect(page.locator('tbody tr td:nth-child(5)')).toHaveText(['pending']);

    await Promise.all([
      page.waitForURL(
        (url) =>
          url.searchParams.get('status') === 'all' &&
          !url.searchParams.has('queue') &&
          !url.searchParams.has('cursor') &&
          !url.searchParams.has('offset'),
      ),
      page.locator('#status-filter').selectOption('all'),
    ]);

    await expect(page.locator('#status-filter')).toHaveValue('all');
    await expect(page.getByLabel('Review queue')).toHaveCount(0);
    await expect(page.locator('tbody tr td:nth-child(5)')).toHaveText([
      'pending',
      'False Positive',
      'ignored',
    ]);

    await Promise.all([
      page.waitForURL(
        (url) =>
          url.searchParams.get('status') === 'all' &&
          url.searchParams.get('includeDeleted') === 'true',
      ),
      page.getByLabel('Show deleted').check(),
    ]);

    await expect(page.locator('#status-filter')).toHaveValue('all');
    await expect(page.getByLabel('Review queue')).toHaveCount(0);
    await expect(page.locator('tbody tr td:nth-child(5)')).toHaveText([
      'pending',
      'False Positive',
      'ignored',
      'deleted',
    ]);

    await Promise.all([
      page.waitForURL(
        (url) =>
          url.searchParams.get('status') === 'all' && !url.searchParams.has('includeDeleted'),
      ),
      page.getByLabel('Show deleted').uncheck(),
    ]);

    await expect(page.locator('#status-filter')).toHaveValue('all');
    await expect(page.getByLabel('Review queue')).toHaveCount(0);
    await expect(page.locator('tbody tr td:nth-child(5)')).toHaveText([
      'pending',
      'False Positive',
      'ignored',
    ]);
  });

  test('clamps out-of-range confidence inputs before navigation without 400 error', async ({
    page,
  }) => {
    await page.goto('/duplicates');

    const minNavigation = page.waitForURL((url) => url.searchParams.get('minConfidence') === '1');
    await page.locator('#min-confidence').fill('8081');
    await page.locator('#min-confidence').blur();
    await minNavigation;
    await expect(page.getByRole('heading', { name: 'Duplicate Groups' })).toBeVisible();

    const maxNavigation = page.waitForURL(
      (url) =>
        url.searchParams.get('maxConfidence') === '0' && !url.searchParams.has('minConfidence'),
    );
    await page.locator('#max-confidence').fill('-15');
    await page.locator('#max-confidence').blur();
    await maxNavigation;
    await expect(page.getByRole('heading', { name: 'Duplicate Groups' })).toBeVisible();
  });

  test('bulk delete review displays human-readable document details from the server plan and submits that exact frozen token', async ({
    page,
  }) => {
    const submittedPayloads: Array<{ planToken: string; confirm: boolean }> = [];
    await page.route('**/api/v1/batch/delete-non-primary', async (route) => {
      submittedPayloads.push(route.request().postDataJSON());
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({ data: {} }),
      });
    });

    await page.goto('/duplicates');
    await page.locator('tbody tr').first().locator('input[type="checkbox"]').check();

    const previewResponsePromise = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/v1/batch/delete-non-primary/preview' &&
        response.request().method() === 'POST',
    );
    await page.getByRole('button', { name: 'Delete Non-Primary' }).click();
    const previewResponse = await previewResponsePromise;
    expect(previewResponse.status()).toBe(200);
    const previewBody = await previewResponse.json();
    const expectedToken: string = previewBody.data.planToken;

    const dialog = page.getByRole('dialog', { name: 'Review documents to delete' });
    await expect(dialog).toContainText('Primary kept: Test Document 1');
    await expect(dialog).toContainText('Alice Corp');
    await expect(dialog).toContainText('2024-01-01');
    await expect(dialog).toContainText('Test Document 2');
    await expect(dialog).toContainText('Bob Industries');
    await expect(dialog).toContainText('2024-02-01');
    expect(submittedPayloads).toEqual([]);

    // Confirm the stored plan row in SQLite remains compact (no display metadata persisted).
    const db = new Database(DB_PATH);
    try {
      const rows = db.prepare('SELECT payload_json FROM reviewed_mutation_plan').all() as Array<{
        payload_json: string;
      }>;
      expect(rows.length).toBeGreaterThanOrEqual(1);
      for (const row of rows) {
        expect(row.payload_json).not.toContain('Test Document 1');
        expect(row.payload_json).not.toContain('Alice Corp');
      }
    } finally {
      db.close();
    }

    await dialog.getByLabel('I reviewed this exact deletion list').check();
    await dialog.getByRole('button', { name: 'Delete 1 document' }).click();
    await page
      .getByRole('dialog', { name: 'Confirm deletion of reviewed documents' })
      .getByRole('button', { name: 'Move documents to recycle bin' })
      .click();

    await expect
      .poll(() => submittedPayloads)
      .toEqual([{ planToken: expectedToken, confirm: true }]);
  });

  test('bulk delete review paginates large plans and refreshes expired plans before deleting', async ({
    page,
  }) => {
    let previewCalls = 0;
    const submittedPayloads: Array<{ planToken: string; confirm: boolean }> = [];
    const buildGroups = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        groupId: `paged-group-${index + 1}`,
        updatedAt: '2026-07-24T10:00:00.000Z',
        primaryDocumentId: `paged-primary-${index + 1}`,
        primaryPaperlessId: 1000 + index + 1,
        primaryDocument: {
          documentId: `paged-primary-${index + 1}`,
          paperlessId: 1000 + index + 1,
          title: `Synthetic Kept Document ${index + 1}`,
          correspondent: 'Synthetic Vendor',
          createdDate: '2026-05-01T00:00:00Z',
        },
        nonPrimaryDocuments: [
          {
            documentId: `paged-dup-${index + 1}`,
            paperlessId: 2000 + index + 1,
            title: `Synthetic Duplicate Document ${index + 1}`,
            correspondent: 'Synthetic Vendor',
            createdDate: '2026-05-02T00:00:00Z',
          },
        ],
      }));

    await page.route('**/api/v1/batch/delete-non-primary/preview', async (route) => {
      previewCalls += 1;
      const isExpiredFirstCall = previewCalls === 1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          data: {
            planToken: isExpiredFirstCall
              ? 'expired-paged-preview-token-000000000001'
              : 'refreshed-paged-preview-token-0000000002',
            expiresAt: isExpiredFirstCall
              ? new Date(Date.now() - 1_000).toISOString()
              : '2099-07-24T12:15:00.000Z',
            groupCount: 25,
            documentCount: 25,
            groups: buildGroups(25),
          },
        }),
      });
    });
    await page.route('**/api/v1/batch/delete-non-primary', async (route) => {
      submittedPayloads.push(route.request().postDataJSON());
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({ data: {} }),
      });
    });

    await page.goto('/duplicates');
    await page.locator('tbody tr').first().locator('input[type="checkbox"]').check();
    await page.getByRole('button', { name: 'Delete Non-Primary' }).click();

    const dialog = page.getByRole('dialog', { name: 'Review documents to delete' });
    await expect(dialog).toContainText('Showing 1-20 of 25 groups');
    await expect(dialog).toContainText('Synthetic Kept Document 1');
    await expect(dialog).not.toContainText('Synthetic Kept Document 25');

    const pager = dialog.getByRole('navigation', { name: 'Deletion preview pages' });
    await pager.getByRole('button', { name: 'Next' }).click();
    await expect(dialog).toContainText('Showing 21-25 of 25 groups');
    await expect(dialog).toContainText('Synthetic Kept Document 25');
    await pager.getByRole('button', { name: 'Previous' }).click();
    await expect(dialog).toContainText('Synthetic Kept Document 1');

    // First plan is expired: alert is shown, Delete stays disabled, Refresh preview loads a fresh token.
    await expect(dialog.getByRole('alert')).toContainText('expired');
    await expect(dialog.getByRole('button', { name: 'Delete 25 documents' })).toBeDisabled();
    await dialog.getByRole('button', { name: 'Refresh preview' }).click();
    await expect.poll(() => previewCalls).toBe(2);
    await expect(dialog.getByRole('alert')).toHaveCount(0);

    await dialog.getByLabel('I reviewed this exact deletion list').check();
    await dialog.getByRole('button', { name: 'Delete 25 documents' }).click();
    await page
      .getByRole('dialog', { name: 'Confirm deletion of reviewed documents' })
      .getByRole('button', { name: 'Move documents to recycle bin' })
      .click();
    await expect
      .poll(() => submittedPayloads)
      .toEqual([{ planToken: 'refreshed-paged-preview-token-0000000002', confirm: true }]);
  });

  test('filter changes navigate client-side, preserve status=all bookmarks, and reset selection', async ({
    page,
  }) => {
    seedCursorInbox();
    await page.goto('/duplicates');
    await page.evaluate(() => {
      (window as Window & { __clientNavMarker?: string }).__clientNavMarker = 'alive';
    });

    // Select a row before changing inbox filters
    await page.locator('tbody tr').first().locator('input[type="checkbox"]').check();
    await expect(page.getByText('1 selected')).toBeVisible();

    await Promise.all([
      page.waitForURL((url) => url.searchParams.get('queue') === 'high-confidence'),
      page.locator('#review-queue').selectOption('high-confidence'),
    ]);
    await expect(page.getByText('1 selected')).toHaveCount(0);
    expect(
      await page.evaluate(
        () => (window as Window & { __clientNavMarker?: string }).__clientNavMarker,
      ),
    ).toBe('alive');

    // Re-select and filter by correspondent via client-side navigation
    await page.locator('tbody tr').first().locator('input[type="checkbox"]').check();
    await expect(page.getByText('1 selected')).toBeVisible();
    await page.locator('#correspondent-filter').fill('Alice Corp');
    await Promise.all([
      page.waitForURL(
        (url) =>
          url.searchParams.get('queue') === 'high-confidence' &&
          url.searchParams.get('correspondent') === 'Alice Corp',
      ),
      page.locator('#correspondent-filter').press('Enter'),
    ]);
    await expect(page.getByText('1 selected')).toHaveCount(0);
    expect(
      await page.evaluate(
        () => (window as Window & { __clientNavMarker?: string }).__clientNavMarker,
      ),
    ).toBe('alive');

    // Switch to legacy mode client-side and verify status=all bookmark + confidence/sort filters
    await Promise.all([
      page.waitForURL((url) => url.searchParams.get('status') === 'pending'),
      page.getByRole('link', { name: 'Use legacy list' }).click(),
    ]);
    expect(
      await page.evaluate(
        () => (window as Window & { __clientNavMarker?: string }).__clientNavMarker,
      ),
    ).toBe('alive');

    await Promise.all([
      page.waitForURL((url) => url.searchParams.get('status') === 'all'),
      page.locator('#status-filter').selectOption('all'),
    ]);
    await page.locator('tbody tr').first().locator('input[type="checkbox"]').check();
    await expect(page.getByText('1 selected')).toBeVisible();

    await Promise.all([
      page.waitForURL(
        (url) =>
          url.searchParams.get('status') === 'all' &&
          url.searchParams.get('sortBy') === 'created_at',
      ),
      page.locator('#sort-by').selectOption('created_at'),
    ]);
    await expect(page.getByText('1 selected')).toHaveCount(0);
    expect(
      await page.evaluate(
        () => (window as Window & { __clientNavMarker?: string }).__clientNavMarker,
      ),
    ).toBe('alive');

    // Reloading the bookmarked status=all URL preserves status=all and sortBy=created_at
    await page.reload();
    await expect(page.locator('#status-filter')).toHaveValue('all');
    await expect(page.locator('#sort-by')).toHaveValue('created_at');
  });

  test('excludes deleted rows from selection and warns on partial or zero batch status updates', async ({
    page,
  }) => {
    await page.goto('/duplicates?status=all&includeDeleted=true');
    const deletedRow = page.locator('tbody tr', { hasText: 'Test Document 6' });
    await expect(deletedRow).toBeVisible();
    await expect(deletedRow.locator('input[type="checkbox"]')).toHaveCount(0);

    await page.getByRole('checkbox', { name: 'Select all groups on this page' }).check();
    await expect(page.getByText('2 selected')).toBeVisible();

    await page.goto('/duplicates?queue=deleted');
    await expect(
      page.getByRole('checkbox', { name: 'Select all groups on this page' }),
    ).toBeDisabled();
    await expect(page.locator('tbody tr input[type="checkbox"]')).toHaveCount(0);

    seedCursorInbox();
    let statusCalls = 0;
    await page.route('**/api/v1/batch/status', async (route) => {
      statusCalls += 1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ data: { updated: statusCalls === 1 ? 1 : 0 } }),
      });
    });

    await page.goto('/duplicates?queue=high-confidence&correspondent=Alice%20Corp');
    const checkboxes = page.locator('tbody tr input[type="checkbox"]');
    await checkboxes.nth(0).check();
    await checkboxes.nth(1).check();
    await page.getByRole('button', { name: 'Keep All' }).click();

    await expect(page.getByRole('status')).toContainText('1 of 2');
    await expect(page.getByRole('status')).not.toContainText('Action completed');

    await checkboxes.nth(0).check();
    await page.getByRole('button', { name: 'Not Duplicates' }).click();

    await expect(page.getByRole('status')).toContainText('0 of 1');
    await expect(page.getByRole('status')).not.toContainText('Action completed');
  });

  test('blocks inbox navigation and shows progress during bulk deletion', async ({ page }) => {
    const finishJob = Promise.withResolvers<void>();
    await page.route('**/api/v1/batch/delete-non-primary', (route) =>
      route.fulfill({ status: 202, json: { data: { jobId: 'busy-inbox-delete' } } }),
    );
    await page.route('**/api/v1/jobs/busy-inbox-delete/progress', async (route) => {
      await finishJob.promise;
      await route.fulfill({
        contentType: 'text/event-stream',
        body: 'event: complete\ndata: {"status":"cancelled"}\n\n',
      });
    });

    try {
      await page.goto('/duplicates?status=all&limit=1');
      const pager = page.getByRole('navigation', { name: 'Duplicate pages' });
      const next = pager.getByText('Next', { exact: true });
      const size = pager.getByLabel('Groups per page');
      const filters = page.getByRole('region', { name: 'Duplicate inbox filters' });
      const status = filters.getByLabel('Status', { exact: true });
      const modeSwitch = filters.getByText('Use review inbox');
      await expect(next).toHaveAttribute('href', /offset=1/);
      await expect(size).toBeEnabled();
      await expect(status).toBeEnabled();

      await page.getByRole('checkbox', { name: 'Select Test Document 1' }).check();
      await page.getByRole('button', { name: 'Delete Non-Primary' }).click();
      await page.getByLabel('I reviewed this exact deletion list').check();
      await page.getByRole('button', { name: 'Delete 1 document' }).click();
      await page.getByRole('button', { name: 'Move documents to recycle bin' }).click();

      const progress = page.getByRole('status').filter({ hasText: 'Starting reviewed deletion' });
      await expect(progress).toBeVisible();
      await expect(next).toBeDisabled();
      await expect(size).toBeDisabled();
      await expect(status).toBeDisabled();
      await expect(filters.getByLabel('Min confidence')).toBeDisabled();
      await expect(filters.getByRole('button', { name: /Sort order/ })).toBeDisabled();
      await expect(modeSwitch).toBeDisabled();
      await next.evaluate((element) => (element as HTMLElement).click());
      await modeSwitch.evaluate((element) => (element as HTMLElement).click());
      await size.dispatchEvent('change');
      await status.dispatchEvent('change');
      await expect(page).toHaveURL('/duplicates?status=all&limit=1');
      await expect(progress).toBeVisible();
      await expect(
        page.getByRole('region', { name: 'Bulk actions' }).getByRole('status'),
      ).toHaveCount(0);
    } finally {
      finishJob.resolve();
    }
  });

  test('confirms leaving the inbox while bulk deletion is running', async ({ page }) => {
    const finishJob = Promise.withResolvers<void>();
    await page.route('**/api/v1/batch/delete-non-primary', (route) =>
      route.fulfill({ status: 202, json: { data: { jobId: 'inbox-navigation-delete' } } }),
    );
    await page.route('**/api/v1/jobs/inbox-navigation-delete/progress', async (route) => {
      await finishJob.promise;
      const result = { status: 'completed', deletedDocuments: 1, deletedGroups: 1 };
      await route.fulfill({
        contentType: 'text/event-stream',
        body: `event: complete\ndata: ${JSON.stringify(result)}\n\n`,
      });
    });
    const confirmations: string[] = [];
    page.on('dialog', async (dialog) => {
      if (dialog.type() === 'confirm') confirmations.push(dialog.message());
      await dialog.dismiss();
    });

    try {
      await page.goto('/duplicates?queue=pending&limit=10');
      const inboxUrl = page.url();
      const row = page.getByRole('row', { name: /Test Document 1/ });
      const detail = row.getByRole('link', { name: 'Test Document 1', exact: true });
      const detailUrl = new URL((await detail.getAttribute('href'))!, inboxUrl).href;
      await row.getByRole('checkbox').check();
      await page.getByRole('button', { name: 'Delete Non-Primary' }).click();
      await page.getByLabel('I reviewed this exact deletion list').check();
      await page.getByRole('button', { name: 'Delete 1 document' }).click();
      await page.getByRole('button', { name: 'Move documents to recycle bin' }).click();

      const progress = page.getByRole('status').filter({ hasText: 'Starting reviewed deletion' });
      await expect(progress).toBeVisible();
      for (const [index, link] of [
        detail,
        page.getByRole('link', { name: 'Similarity Graph' }),
        page.getByRole('link', { name: 'Bulk Operations Wizard' }),
      ].entries()) {
        await link.click();
        await expect
          .poll(() => confirmations.length, { message: 'Leaving during deletion must ask first' })
          .toBe(index + 1);
        expect(confirmations[index]).toMatch(/progress/i);
        await expect(page).toHaveURL(inboxUrl);
        await expect(progress).toBeVisible();
      }

      const previewTrigger = row.getByRole('button', { name: /^Preview .* members in / });
      await previewTrigger.press('Enter');
      const preview = page.getByRole('dialog', { name: 'Test Document 1' });
      const previewLink = preview.getByRole('link', { name: 'Open Full Detail' });
      await previewLink.press('Enter');
      await expect.poll(() => confirmations.length).toBe(4);
      await expect(page).toHaveURL(inboxUrl);
      await expect(previewLink).toBeFocused();
      await previewLink.press('Escape');
      await expect(previewTrigger).toBeFocused();
      await expect(progress).toBeVisible();

      finishJob.resolve();
      const complete = page.getByRole('dialog', { name: 'Delete complete' });
      await expect(complete).toBeVisible();
      await complete.getByRole('button', { name: 'Close', exact: true }).click();
      await expect(progress).toBeHidden();
      await detail.click();
      await expect(page).toHaveURL(detailUrl);
      expect(confirmations).toHaveLength(4);
    } finally {
      finishJob.resolve();
    }
  });

  test('preserves eligible selection after failed or cancelled bulk delete and prunes deleted rows', async ({
    page,
  }) => {
    seedCursorInbox();
    let jobCalls = 0;

    await page.route('**/api/v1/batch/delete-non-primary/preview', async (route) => {
      const { groupIds } = route.request().postDataJSON() as { groupIds: string[] };
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          data: {
            planToken: `retry-plan-token-${groupIds.length}`.padEnd(40, '0'),
            expiresAt: '2099-07-24T12:15:00.000Z',
            groupCount: groupIds.length,
            documentCount: groupIds.length,
            groups: groupIds.map((groupId, index) => ({
              groupId,
              updatedAt: '2026-07-24T11:00:00.000Z',
              primaryDocumentId: `primary-${groupId}`,
              primaryPaperlessId: 100 + index,
              nonPrimaryDocuments: [{ documentId: `dup-${groupId}`, paperlessId: 200 + index }],
            })),
          },
        }),
      });
    });

    await page.route('**/api/v1/batch/delete-non-primary', async (route) => {
      jobCalls += 1;
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({ data: { jobId: `e2e-delete-outcome-${jobCalls}` } }),
      });
    });

    await page.route('**/api/v1/jobs/e2e-delete-outcome-1/progress', async (route) => {
      const db = new Database(DB_PATH);
      try {
        db.prepare(
          "UPDATE duplicate_group SET status = 'deleted' WHERE id = 'cursor-group-0'",
        ).run();
      } finally {
        db.close();
      }
      await route.fulfill({
        contentType: 'text/event-stream',
        body: `event: complete\ndata: ${JSON.stringify({ status: 'failed', progress: 0.5 })}\n\n`,
      });
    });

    await page.route('**/api/v1/jobs/e2e-delete-outcome-2/progress', async (route) => {
      await route.fulfill({
        contentType: 'text/event-stream',
        body: `event: complete\ndata: ${JSON.stringify({ status: 'cancelled', progress: 0 })}\n\n`,
      });
    });

    await page.goto('/duplicates?queue=high-confidence&correspondent=Alice%20Corp&limit=10');
    const first = page.getByRole('checkbox', { name: 'Select Cursor Pending 0' });
    const second = page.getByRole('checkbox', { name: 'Select Cursor Pending 1' });
    await first.check();
    await second.check();
    await expect(page.getByText('2 selected')).toBeVisible();

    await page.getByRole('button', { name: 'Delete Non-Primary' }).click();
    await page.getByLabel('I reviewed this exact deletion list').check();
    await page.getByRole('button', { name: 'Delete 2 documents' }).click();
    await page.getByRole('button', { name: 'Move documents to recycle bin' }).click();

    await expect(page.getByRole('alert')).toContainText('Deletion failed');
    await expect(page.getByText('1 selected')).toBeVisible();
    await expect(second).toBeChecked();
    await expect(first).toHaveCount(0);

    // Retry immediately using the preserved eligible selection
    await page.getByRole('button', { name: 'Delete Non-Primary' }).click();
    await page.getByLabel('I reviewed this exact deletion list').check();
    await page.getByRole('button', { name: 'Delete 1 document' }).click();
    await page.getByRole('button', { name: 'Move documents to recycle bin' }).click();

    await expect(page.getByRole('status').filter({ hasText: /cancelled/i })).toBeVisible();
    await expect(page.getByText('1 selected')).toBeVisible();
    await expect(second).toBeChecked();
  });

  test('keeps a conflicted group selected after a completed bulk deletion', async ({ page }) => {
    const db = new Database(DB_PATH);
    let deletedGroupId: string;
    let conflictedGroupId: string;
    try {
      const groupInStatus = db.prepare('SELECT id FROM duplicate_group WHERE status = ?').pluck();
      deletedGroupId = groupInStatus.get('pending') as string;
      conflictedGroupId = groupInStatus.get('ignored') as string;
      db.prepare("UPDATE duplicate_group SET status = 'pending' WHERE id = ?").run(
        conflictedGroupId,
      );
    } finally {
      db.close();
    }

    await page.route('**/api/v1/batch/delete-non-primary', (route) =>
      route.fulfill({ status: 202, json: { data: { jobId: 'conflicted-inbox-delete' } } }),
    );
    await page.route('**/api/v1/jobs/conflicted-inbox-delete/progress', async (route) => {
      const db = new Database(DB_PATH);
      try {
        db.prepare("UPDATE duplicate_group SET status = 'deleted' WHERE id = ?").run(
          deletedGroupId,
        );
      } finally {
        db.close();
      }
      const result = {
        status: 'completed',
        deletedDocuments: 1,
        deletedGroups: 1,
        conflicts: [{ groupId: conflictedGroupId, reason: 'changed' }],
      };
      await route.fulfill({
        contentType: 'text/event-stream',
        body: `event: complete\ndata: ${JSON.stringify(result)}\n\n`,
      });
    });
    await page.route('**/api/v1/paperless/trash', (route) =>
      route.fulfill({ json: { data: { count: 1 } } }),
    );

    await page.goto('/duplicates');
    const first = page.getByRole('checkbox', { name: 'Select Test Document 1' });
    const second = page.getByRole('checkbox', { name: 'Select Test Document 3' });
    await first.check();
    await second.check();
    await page.getByRole('button', { name: 'Delete Non-Primary' }).click();
    await page.getByLabel('I reviewed this exact deletion list').check();
    await page.getByRole('button', { name: 'Delete 3 documents' }).click();
    await page.getByRole('button', { name: 'Move documents to recycle bin' }).click();

    const prompt = page.getByRole('dialog', { name: 'Delete complete' });
    await prompt.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(
      page.getByRole('status').filter({ hasText: 'skipped due to conflict' }),
    ).toBeVisible();
    await expect(first).toHaveCount(0);
    await expect(second).toBeChecked();
    await expect(page.getByText('1 selected')).toBeVisible();
  });

  test('refreshes the purge count after a stale confirmation without purging', async ({ page }) => {
    await page.goto('/duplicates');
    await page.getByRole('button', { name: 'Purge All 1 Deleted', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Purge All 1 Deleted Group' });
    await expect(dialog).toBeVisible();

    const db = new Database(DB_PATH);
    try {
      db.prepare("UPDATE duplicate_group SET status = 'deleted' WHERE status = 'pending'").run();
    } finally {
      db.close();
    }

    const request = page.waitForRequest('**/api/v1/batch/purge-deleted');
    await dialog.getByRole('button', { name: 'Purge All', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('2 deleted groups');
    expect((await request).postDataJSON()).toEqual({ expectedCount: 1 });
    await expect(
      page.getByRole('button', { name: 'Purge All 2 Deleted', exact: true }),
    ).toBeEnabled();
  });

  test('disables arrow-key paging while rows are selected or a bulk action is in flight', async ({
    page,
  }) => {
    seedCursorInbox();
    const db = new Database(DB_PATH);
    try {
      const deletedAt = '2024-04-02T00:00:00Z';
      db.prepare(
        `INSERT INTO document (id, paperless_id, title, correspondent, processing_status, synced_at)
         VALUES ('cursor-doc-deleted', 10101, 'Cursor Deleted', 'Alice Corp', 'completed', ?)`,
      ).run(deletedAt);
      db.prepare(
        `INSERT INTO duplicate_group (id, confidence_score, algorithm_version, status, created_at, updated_at)
         VALUES ('cursor-group-deleted', 0.95, 'v1', 'deleted', ?, ?)`,
      ).run(deletedAt, deletedAt);
      db.prepare(
        `INSERT INTO duplicate_member (id, group_id, document_id, is_primary)
         VALUES ('cursor-member-deleted', 'cursor-group-deleted', 'cursor-doc-deleted', 1)`,
      ).run();
    } finally {
      db.close();
    }
    await page.goto('/duplicates?queue=high-confidence&correspondent=Alice%20Corp&limit=2');

    const first = page.getByRole('checkbox', { name: 'Select Cursor Pending 0' });
    await first.check();
    await page.locator('main h1').focus();
    await page.keyboard.press('ArrowRight');
    await expect(page).toHaveURL((url) => !url.searchParams.has('cursor'));

    await first.uncheck();
    await page.locator('main h1').focus();
    await page.keyboard.press('ArrowRight');
    await expect(page).toHaveURL((url) => Boolean(url.searchParams.get('cursor')));
    await expect(page.getByRole('link', { name: 'Previous' })).toBeVisible();
    await page.locator('main h1').focus();
    await page.keyboard.press('ArrowLeft');
    await expect(page).toHaveURL((url) => !url.searchParams.has('cursor'));
    await expect(page.getByRole('checkbox', { name: 'Select Cursor Pending 0' })).toBeVisible();

    let resolvePurge!: () => void;
    const purgeGate = new Promise<void>((resolve) => {
      resolvePurge = resolve;
    });
    let markPurgeStarted!: () => void;
    const purgeStarted = new Promise<void>((resolve) => {
      markPurgeStarted = resolve;
    });
    await page.route('**/api/v1/batch/purge-deleted', async (route) => {
      markPurgeStarted();
      await purgeGate;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ data: { purged: 1 } }),
      });
    });

    await expect(async () => {
      await page.getByRole('button', { name: /Purge All \d+ Deleted/ }).click();
      await expect(page.getByRole('dialog', { name: /Purge All \d+ Deleted Groups?/ })).toBeVisible(
        {
          timeout: 500,
        },
      );
    }).toPass({ timeout: 10_000 });
    await page
      .getByRole('dialog', { name: /Purge All \d+ Deleted Groups?/ })
      .getByRole('button', { name: 'Purge All', exact: true })
      .click();
    await purgeStarted;

    await page.locator('main h1').focus();
    await page.keyboard.press('ArrowRight');
    await expect(page).toHaveURL((url) => !url.searchParams.has('cursor'));

    resolvePurge();
    await expect(page.getByRole('status')).toContainText('Purged 1 deleted group');
    await expect(page.getByRole('checkbox', { name: 'Select Cursor Pending 0' })).toBeEnabled();
    await page.locator('main h1').focus();
    await page.keyboard.press('ArrowRight');
    await expect(page).toHaveURL((url) => Boolean(url.searchParams.get('cursor')));
  });

  test('prevents Escape, backdrop, and Cancel dismissal of bulk delete preview while deletion is in flight', async ({
    page,
  }) => {
    let releaseExecute!: () => void;
    const executeGate = new Promise<void>((resolve) => {
      releaseExecute = resolve;
    });
    let markExecuteStarted!: () => void;
    const executeStarted = new Promise<void>((resolve) => {
      markExecuteStarted = resolve;
    });

    await page.route('**/api/v1/batch/delete-non-primary/preview', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          data: {
            planToken: 'inflight-preview-plan-token-00000000001',
            expiresAt: '2099-07-24T12:15:00.000Z',
            groupCount: 1,
            documentCount: 1,
            groups: [
              {
                groupId: 'inflight-group',
                updatedAt: '2026-07-24T11:00:00.000Z',
                primaryDocumentId: 'inflight-primary',
                primaryPaperlessId: 101,
                nonPrimaryDocuments: [{ documentId: 'inflight-dup', paperlessId: 202 }],
              },
            ],
          },
        }),
      });
    });

    await page.route('**/api/v1/batch/delete-non-primary', async (route) => {
      markExecuteStarted();
      await executeGate;
      await route.fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify({ error: { message: 'Reviewed plan expired' } }),
      });
    });

    await page.goto('/duplicates');
    await page.locator('tbody tr').first().locator('input[type="checkbox"]').check();
    await page.getByRole('button', { name: 'Delete Non-Primary' }).click();

    const dialog = page.getByRole('dialog', { name: 'Review documents to delete' });
    await dialog.getByLabel('I reviewed this exact deletion list').check();
    await dialog.getByRole('button', { name: 'Delete 1 document' }).click();
    await page
      .getByRole('dialog', { name: 'Confirm deletion of reviewed documents' })
      .getByRole('button', { name: 'Move documents to recycle bin' })
      .click();

    await executeStarted;
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeDisabled();

    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await page.mouse.click(2, 2);
    await expect(dialog).toBeVisible();

    releaseExecute();
    await expect(dialog.getByRole('alert')).toContainText('Reviewed plan expired');
    await expect(dialog).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  });
});
