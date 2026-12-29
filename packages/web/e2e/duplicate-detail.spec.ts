import { test, expect } from './fixtures/test-app';
import type { SeedResult } from './fixtures/seed-data';
import Database from 'better-sqlite3';
import { DB_PATH } from './fixtures/test-app';

test.describe('Duplicate Detail Page', () => {
  let seed: SeedResult;

  test.beforeEach(async ({ seedDB }) => {
    seed = seedDB();
  });

  test.afterEach(async ({ clearDB }) => {
    clearDB();
  });

  test('page loads with group info', async ({ page }) => {
    const groupId = seed.groupIds[0];
    await page.goto(`/duplicates/${groupId}`);

    // Page title should contain group info
    await expect(page).toHaveTitle(/Paperless NGX Dedupe/);

    // Header should show confidence badge
    await expect(page.locator('main h1')).toBeVisible();
  });

  test('breadcrumb back link works', async ({ page }) => {
    const groupId = seed.groupIds[0];
    await page.goto(`/duplicates/${groupId}`);

    const backLink = page.locator('main').getByRole('link', { name: /Back to Duplicates/ });
    await expect(backLink).toBeVisible();
    await expect(backLink).toHaveAttribute('href', '/duplicates');
  });

  test('group header shows confidence and status badges', async ({ page }) => {
    const groupId = seed.groupIds[0];
    await page.goto(`/duplicates/${groupId}`);

    // The header area should contain algorithm version text
    await expect(page.getByText(/Algorithm v/)).toBeVisible();
  });

  test('action bar renders with status action buttons', async ({ page }) => {
    const groupId = seed.groupIds[0];
    await page.goto(`/duplicates/${groupId}`);

    // GroupActionBar should render action buttons for pending groups
    await expect(page.getByRole('button', { name: 'Not a Duplicate' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Keep All' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Delete Duplicates' })).toBeVisible();
  });

  for (const [layout, width] of [
    ['desktop', 1280],
    ['narrow', 390],
  ] as const) {
    test(`comparison keyboard: ${layout} layout follows DOM order and scrolls the OCR diff`, async ({
      page,
    }) => {
      const groupId = seed.groupIds[0];
      await page.setViewportSize({ width, height: 844 });
      const lines = 'Synthetic OCR line\n'.repeat(70);
      await page.route(`**/api/v1/duplicates/${groupId}/content?*`, (route) =>
        route.fulfill({
          json: {
            data: { docA: { fullText: `${lines}Before` }, docB: { fullText: `${lines}After` } },
          },
        }),
      );
      await page.goto(`/duplicates/${groupId}`);

      const actions = page.getByRole('group', { name: 'Duplicate group actions' });
      const advance = page.getByRole('checkbox', { name: 'Go to next group after an action' });
      const actionsBox = (await actions.boundingBox())!;
      const advanceBox = (await advance.boundingBox())!;
      if (layout === 'desktop') expect(actionsBox.y).toBeLessThan(advanceBox.y);
      else expect(actionsBox.y).toBeGreaterThan(advanceBox.y);

      const advanceElement = await advance.elementHandle();
      expect(
        await actions.evaluate(
          (bar, checkbox) =>
            Boolean(
              checkbox && bar.compareDocumentPosition(checkbox) & Node.DOCUMENT_POSITION_FOLLOWING,
            ),
          advanceElement,
        ),
        'Group actions must precede comparison controls in the DOM',
      ).toBe(true);
      await actions.getByRole('button', { name: 'Delete Duplicates' }).focus();
      await page.keyboard.press('Tab');
      await expect(advance).toBeFocused();

      const diff = page.getByRole('region', { name: 'OCR Text Comparison' });
      await page.getByRole('heading', { name: 'OCR Text Comparison' }).scrollIntoViewIfNeeded();
      await expect(diff).toContainText('Synthetic OCR line');
      await page.getByRole('button', { name: 'Delete from Paperless', exact: true }).focus();
      await page.keyboard.press('Tab');
      await expect(diff).toBeFocused();
      await page.keyboard.press('PageDown');
      await expect.poll(() => diff.evaluate((region) => region.scrollTop)).toBeGreaterThan(0);
    });

    test(`comparison keyboard: ${layout} deletion plan can be reached and scrolled`, async ({
      page,
    }) => {
      const groupId = seed.groupIds[0];
      await page.setViewportSize({ width, height: 844 });
      const nonPrimaryDocuments = Array.from({ length: 40 }, (_, i) => ({
        documentId: `synthetic-copy-${i}`,
        paperlessId: 200 + i,
      }));
      await page.route('**/api/v1/batch/delete-non-primary/preview', (route) =>
        route.fulfill({
          json: {
            data: {
              planToken: 'synthetic-keyboard-plan',
              expiresAt: '2099-01-01T00:00:00Z',
              groupCount: 1,
              documentCount: nonPrimaryDocuments.length,
              groups: [{ groupId, primaryPaperlessId: 101, nonPrimaryDocuments }],
            },
          },
        }),
      );
      await page.route('**/api/v1/batch/delete-non-primary', (route) => route.abort());
      await page.goto(`/duplicates/${groupId}`);
      await page.getByRole('button', { name: 'Delete Duplicates', exact: true }).press('Enter');
      const dialog = page.getByRole('dialog', { name: 'Delete Non-Primary Documents' });
      const plan = dialog.getByRole('region', { name: 'Deletion plan' });
      await expect(plan).toContainText('Documents to remove');
      await dialog.getByRole('checkbox', { name: 'Copy missing tags', exact: false }).focus();
      await page.keyboard.press('Tab');
      await expect(plan).toBeFocused();
      await page.keyboard.press('PageDown');
      await expect.poll(() => plan.evaluate((region) => region.scrollTop)).toBeGreaterThan(0);
    });
  }

  test('members table lists all members', async ({ page }) => {
    const groupId = seed.groupIds[0];
    await page.goto(`/duplicates/${groupId}`);

    // Members heading
    await expect(page.getByRole('heading', { name: 'Members', exact: true })).toBeVisible();

    // Members table should have headers
    const membersTable = page.locator('table').first();
    await expect(membersTable.getByText('Title')).toBeVisible();
    await expect(membersTable.getByText('Correspondent')).toBeVisible();
    await expect(membersTable.getByText('Role')).toBeVisible();

    // Should show primary badge for primary member (scoped to table to avoid matching ConfirmDialog)
    await expect(page.locator('table').getByText('Primary').first()).toBeVisible();
  });

  test('set primary button visible for non-primary members', async ({ page }) => {
    const groupId = seed.groupIds[0];
    await page.goto(`/duplicates/${groupId}`);

    // The first group has 2 members, one non-primary should have "Set as Primary" button
    await expect(page.getByRole('button', { name: 'Set as Primary' })).toBeVisible();
  });

  test('review recovery: a failed primary update is announced', async ({ page }) => {
    const groupId = seed.groupIds[0];
    const primaryEndpoint = `**/api/v1/duplicates/${groupId}/primary`;
    await page.route(primaryEndpoint, (route) => route.fulfill({ status: 500 }));
    await page.goto(`/duplicates/${groupId}`);
    await expect(page.getByText('Loading file metadata…')).toBeHidden();

    const setPrimary = page.getByRole('button', { name: 'Set as Primary', exact: true });
    const rejected = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/duplicates/${groupId}/primary`) &&
        response.request().method() === 'PUT',
    );
    await setPrimary.click();
    expect((await rejected).status()).toBe(500);
    await expect(page.getByRole('main').getByRole('alert')).toContainText(
      'Failed to set primary document',
    );
    await expect(setPrimary).toBeEnabled();
    await expect(page.getByRole('heading', { name: 'Test Document 1', exact: true })).toBeVisible();
  });

  test('review recovery: selected primary stays busy through refresh and persists', async ({
    page,
  }) => {
    const groupId = seed.groupIds[0];
    await page.goto(`/duplicates/${groupId}`);
    await expect(page.getByText('Loading file metadata…')).toBeHidden();

    const refreshURL = `**/duplicates/${groupId}/__data.json*`;
    const refresh = Promise.withResolvers<void>();
    await page.route(refreshURL, async (route) => {
      await refresh.promise;
      await route.continue();
    });
    const members = page.locator('table').first().locator('tbody tr');
    const promotedTitle = (await members.nth(1).locator('td').first().textContent())?.trim();
    try {
      const refreshing = page.waitForRequest(refreshURL);
      await members.nth(1).getByRole('button', { name: 'Set as Primary' }).click();
      await refreshing;
      await expect(members.nth(1).getByRole('button', { name: 'Setting...' })).toBeDisabled();
    } finally {
      refresh.resolve();
    }
    const promotedRow = page
      .locator('table')
      .first()
      .locator('tbody tr')
      .filter({ hasText: promotedTitle ?? '' });
    await expect(promotedRow.getByText('Primary', { exact: true })).toBeVisible();

    await page.reload();
    const reloadedPrimaryRow = page
      .locator('table')
      .first()
      .locator('tbody tr')
      .filter({ hasText: promotedTitle ?? '' });
    await expect(reloadedPrimaryRow.getByText('Primary', { exact: true })).toBeVisible();
  });

  test('document comparison section renders', async ({ page }) => {
    const groupId = seed.groupIds[0];
    await page.goto(`/duplicates/${groupId}`);

    await expect(page.getByText('Document Comparison')).toBeVisible();
  });

  test('review recovery: retry loads the OCR diff after a failed request', async ({ page }) => {
    const groupId = seed.groupIds[0];
    await page.route(
      `**/api/v1/duplicates/${groupId}/content?*`,
      (route) =>
        route.fulfill({
          status: 500,
        }),
      { times: 1 },
    );
    await page.goto(`/duplicates/${groupId}`);

    await page.getByRole('heading', { name: 'OCR Text Comparison' }).scrollIntoViewIfNeeded();
    const retry = page.getByRole('button', { name: 'Retry OCR text', exact: true });
    await expect(retry).toBeVisible();
    const alert = page.getByRole('main').getByRole('alert');
    await expect(alert).toContainText('Failed to load content');
    const diffLoaded = page.waitForResponse(
      (response) => new URL(response.url()).pathname === `/api/v1/duplicates/${groupId}/content`,
    );
    await retry.click();
    expect((await diffLoaded).status()).toBe(200);
    await expect(page.locator('pre')).toContainText('content of test document');
    await expect(alert).toHaveCount(0);
  });

  for (const action of ['Remove from Group', 'Delete from Paperless']) {
    test(`review recovery: ${action} names the compared document`, async ({ page }) => {
      await page.goto(`/duplicates/${seed.groupIds[0]}`);
      await expect(page.getByText('Loading file metadata…')).toBeHidden();
      await page.getByRole('button', { name: action, exact: true }).click();

      const dialog = page.getByRole('dialog', { name: action, exact: true });
      await expect(dialog).toBeVisible();
      await expect(dialog).toHaveAccessibleDescription(/Test Document 2/);
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    });
  }

  test('visual comparison uses browser-authorized thumbnail and PDF proxy URLs', async ({
    page,
    request,
  }) => {
    expect((await request.post('http://localhost:18923/__control__/reset')).ok()).toBe(true);
    const mediaResponses: Array<{ url: string; status: number; cacheControl: string }> = [];
    page.on('response', (response) => {
      if (/\/api\/v1\/paperless\/documents\/\d+\/(thumb|preview)/.test(response.url())) {
        mediaResponses.push({
          url: response.url(),
          status: response.status(),
          cacheControl: response.headers()['cache-control'],
        });
      }
    });

    await page.goto(`/duplicates/${seed.groupIds[0]}`);
    await expect
      .poll(() => mediaResponses.filter(({ url }) => url.includes('/thumb')).length)
      .toBe(2);

    const thumbnailResponses = mediaResponses.filter(({ url }) => url.includes('/thumb'));
    expect(thumbnailResponses).toHaveLength(2);
    for (const response of thumbnailResponses) {
      expect(response.url).toMatch(/\/thumb\?access=\d+\.[\w-]+$/);
      expect(response.url).not.toContain('test-token-e2e');
      expect(response.status).toBe(200);
      expect(response.cacheControl).toBe('private, max-age=3600');
    }

    const images = page.locator('img[src*="/thumb?access="]');
    await expect(images).toHaveCount(2);
    for (const image of await images.all()) {
      await expect
        .poll(() => image.evaluate((element) => (element as HTMLImageElement).naturalWidth))
        .toBeGreaterThan(0);
    }

    await page.getByRole('button', { name: 'View PDF' }).first().click();
    await expect
      .poll(() => mediaResponses.filter(({ url }) => url.includes('/preview')).length)
      .toBe(1);

    const previewResponse = mediaResponses.find(({ url }) => url.includes('/preview'));
    expect(previewResponse?.url).toMatch(/\/preview\?access=\d+\.[\w-]+$/);
    expect(previewResponse?.url).not.toContain('test-token-e2e');
    expect(previewResponse?.status).toBe(200);
    expect(previewResponse?.cacheControl).toBe('private, max-age=3600');
    const preview = await request.get(previewResponse!.url);
    expect(preview.status()).toBe(200);
    expect(preview.headers()['content-type']).toBe('application/pdf');
    expect((await preview.body()).subarray(0, 8).toString()).toBe('%PDF-1.4');

    const tampered = new URL(previewResponse!.url);
    const [expiresAt, signature] = tampered.searchParams.get('access')!.split('.');
    const replacement = signature[0] === 'A' ? 'B' : 'A';
    tampered.searchParams.set('access', `${expiresAt}.${replacement}${signature.slice(1)}`);
    const rejected = await request.get(tampered.toString());
    expect(rejected.status()).toBe(401);
    expect((await rejected.json()).error.code).toBe('UNAUTHORIZED');
  });

  test('confidence breakdown section renders', async ({ page }) => {
    const groupId = seed.groupIds[0];
    await page.goto(`/duplicates/${groupId}`);

    // ConfidenceBreakdown heading
    await expect(page.getByText('Confidence Breakdown')).toBeVisible();
  });

  test('shows why documents matched and their key differences', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const db = new Database(DB_PATH);
    db.prepare('UPDATE document_content SET normalized_text = ? WHERE document_id = ?').run(
      'invoice number inv-2024-001 date 15/01/2024 total £1234.56 from lhr to jfk',
      seed.documentIds[0],
    );
    db.prepare('UPDATE document_content SET normalized_text = ? WHERE document_id = ?').run(
      'invoice number inv-2024-001 date 16/01/2024 total £1234.56 from jfk to lhr',
      seed.documentIds[1],
    );
    db.close();

    await page.goto(`/duplicates/${seed.groupIds[0]}`);

    const explanation = page.getByRole('region', { name: 'Match explanation' });
    await expect(explanation.getByRole('heading', { name: 'Why these matched' })).toBeVisible();
    await expect(explanation.getByText('1234.56').first()).toBeVisible();
    await expect(explanation.getByRole('heading', { name: 'Key differences' })).toBeVisible();
    await expect(explanation.getByText('lhr → jfk')).toBeVisible();
    await expect(explanation.getByText('jfk → lhr')).toBeVisible();

    const primary = page.getByRole('article', { name: 'Primary Document' });
    const compared = page.getByRole('article', { name: 'Compared Document' });
    await expect(primary).toBeVisible();
    await expect(compared).toBeVisible();
    const primaryBox = await primary.boundingBox();
    const comparedBox = await compared.boundingBox();
    expect(comparedBox!.y).toBeGreaterThanOrEqual(primaryBox!.y + primaryBox!.height);
    expect(comparedBox!.x + comparedBox!.width).toBeLessThanOrEqual(390);
    expect(primaryBox!.x).toBeGreaterThanOrEqual(0);
  });

  test('comparison and decisions remain reachable with enlarged text', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 576 });
    await page.goto(`/duplicates/${seed.groupIds[0]}`);
    await page.addStyleTag({ content: 'html { font-size: 32px; }' });

    const comparison = page.getByRole('heading', { name: 'Document Comparison', exact: true });
    await comparison.scrollIntoViewIfNeeded();
    await expect(comparison).toBeInViewport();

    const decision = page.getByRole('button', { name: 'Keep All', exact: true });
    await decision.scrollIntoViewIfNeeded();
    await expect(decision).toBeInViewport();
  });

  test('404 for non-existent group', async ({ page }) => {
    const response = await page.goto('/duplicates/nonexistent-id');
    expect(response?.status()).toBe(404);
  });

  test('group with 3 members shows secondary selector', async ({ page }) => {
    // Group 2 has 3 members
    const groupId = seed.groupIds[1];
    await page.goto(`/duplicates/${groupId}`);

    // With 3 members (1 primary + 2 secondary), secondary selector buttons should appear
    await expect(page.getByText('Document Comparison')).toBeVisible();
  });
});

test.describe('Next duplicate in the review queue', () => {
  let seed: SeedResult;
  test.beforeEach(({ seedDB }) => {
    seed = seedDB();
    const db = new Database(DB_PATH);
    db.prepare("UPDATE duplicate_group SET status='pending'").run();
    db.close();
  });
  test.afterEach(({ clearDB }) => clearDB());

  test('queue API metadata is additive, positional and validates filters', async ({ request }) => {
    const path = `/api/v1/duplicates/${seed.groupIds[0]}`;
    const original = await (await request.get(path)).json();
    expect(original).not.toHaveProperty('meta');
    const queued = await (await request.get(`${path}?queue=pending`)).json();
    expect(queued).toEqual({ ...original, meta: { nextGroupId: seed.groupIds[1] } });
    expect(
      (await (await request.get(`${path}?queue=ambiguous&correspondent=Alice%20Corp`)).json()).meta
        .nextGroupId,
    ).toBe(seed.groupIds[1]);
    for (const query of [
      'queue=invalid',
      'queue=pending&correspondent=',
      'queue=pending&correspondent=' + 'x'.repeat(201),
    ]) {
      const response = await request.get(`${path}?${query}`);
      expect(response.status()).toBe(400);
      expect((await response.json()).error.code).toBe('VALIDATION_FAILED');
    }
    await request.put(`${path}/status`, { data: { status: 'false_positive' } });
    expect((await (await request.get(`${path}?queue=pending`)).json()).meta.nextGroupId).toBe(
      seed.groupIds[1],
    );
  });

  for (const action of ['Not a Duplicate', 'Keep All'])
    test(`${action} advances and preserves return filters`, async ({ page, request }) => {
      const returnParams = 'queue=pending&correspondent=Alice+Corp&minConfidence=0.8';
      await page.goto(
        `/duplicates/${seed.groupIds[0]}?returnParams=${encodeURIComponent(returnParams)}`,
      );
      await page.getByRole('button', { name: action, exact: true }).click();
      await expect(page).toHaveURL(
        `/duplicates/${seed.groupIds[1]}?returnParams=${encodeURIComponent(returnParams)}`,
      );
      expect(
        (await (await request.get(`/api/v1/duplicates/${seed.groupIds[0]}`)).json()).data.status,
      ).toBe(action === 'Keep All' ? 'ignored' : 'false_positive');
    });

  test('Skip changes no status and the last group offers the return link', async ({
    page,
    request,
  }) => {
    await page.goto(`/duplicates/${seed.groupIds[0]}`);
    await page.getByRole('button', { name: 'Skip', exact: true }).click();
    await expect(page).toHaveURL(`/duplicates/${seed.groupIds[1]}?returnParams=`);
    expect(
      (await (await request.get(`/api/v1/duplicates/${seed.groupIds[0]}`)).json()).data.status,
    ).toBe('pending');
    await page.getByRole('button', { name: 'Skip', exact: true }).click();
    await expect(page).toHaveURL(`/duplicates/${seed.groupIds[2]}?returnParams=`);
    await expect(page.getByRole('button', { name: 'Skip', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Not a Duplicate', exact: true }).click();
    await expect(page.getByText('Queue empty', { exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Return to queue', exact: true })).toHaveAttribute(
      'href',
      '/duplicates',
    );
  });

  test('the auto-advance preference persists and invalid return filters use pending', async ({
    page,
    request,
  }) => {
    const path = `/duplicates/${seed.groupIds[0]}?returnParams=${encodeURIComponent('queue=invalid&correspondent=')}`;
    await page.goto(path);
    const toggle = page.getByLabel('Go to next group after an action');
    await expect(toggle).toBeChecked();
    await toggle.uncheck();
    await page.reload();
    await expect(toggle).not.toBeChecked();
    await page.getByRole('button', { name: 'Keep All', exact: true }).click();
    await expect(page).toHaveURL(path);
    await expect
      .poll(
        async () =>
          (await (await request.get(`/api/v1/duplicates/${seed.groupIds[0]}`)).json()).data.status,
      )
      .toBe('ignored');
    await expect(page.getByRole('button', { name: 'Skip', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Skip', exact: true }).click();
    await expect(page).toHaveURL(
      `/duplicates/${seed.groupIds[1]}?returnParams=${encodeURIComponent('queue=invalid&correspondent=')}`,
    );
  });

  test('Previous button navigates backward through queue with filters preserved and is disabled on first group', async ({
    page,
  }) => {
    const returnParams = 'queue=pending';
    const encoded = encodeURIComponent(returnParams);
    await page.goto(`/duplicates/${seed.groupIds[0]}?returnParams=${encoded}`);

    const previousButton = page.getByRole('button', { name: 'Previous', exact: true });
    await expect(previousButton).toBeDisabled();

    await page.getByRole('button', { name: 'Skip', exact: true }).click();
    await expect(page).toHaveURL(`/duplicates/${seed.groupIds[1]}?returnParams=${encoded}`);
    await expect(previousButton).toBeEnabled();

    await page.getByRole('button', { name: 'Skip', exact: true }).click();
    await expect(page).toHaveURL(`/duplicates/${seed.groupIds[2]}?returnParams=${encoded}`);
    await expect(previousButton).toBeEnabled();

    await previousButton.click();
    await expect(page).toHaveURL(`/duplicates/${seed.groupIds[1]}?returnParams=${encoded}`);

    await previousButton.click();
    await expect(page).toHaveURL(`/duplicates/${seed.groupIds[0]}?returnParams=${encoded}`);
    await expect(previousButton).toBeDisabled();

    // Correspondent filter keeps Previous/Skip scoped to matching groups (0 and 1, excluding 2)
    const filteredParams = encodeURIComponent('queue=pending&correspondent=Alice+Corp');
    await page.goto(`/duplicates/${seed.groupIds[0]}?returnParams=${filteredParams}`);
    await expect(previousButton).toBeDisabled();
    await page.getByRole('button', { name: 'Skip', exact: true }).click();
    await expect(page).toHaveURL(`/duplicates/${seed.groupIds[1]}?returnParams=${filteredParams}`);
    await expect(page.getByRole('button', { name: 'Skip', exact: true })).toHaveCount(0);
    await expect(previousButton).toBeEnabled();
    await previousButton.click();
    await expect(page).toHaveURL(`/duplicates/${seed.groupIds[0]}?returnParams=${filteredParams}`);
    await expect(previousButton).toBeDisabled();
  });

  for (const [action, from, to, title] of [
    ['Skip', 0, 1, 'Test Document 1'],
    ['Previous', 1, 0, 'Test Document 3'],
  ] as const) {
    test(`review recovery: ${action} keeps the Documents return link`, async ({ page }) => {
      const returnTo = '/documents?library=true&tag=important';
      await page.goto(returnTo);
      await page
        .getByRole('link', { name: `1 group, review duplicates for ${title}`, exact: true })
        .click();
      await expect(page).toHaveURL((url) => url.pathname === `/duplicates/${seed.groupIds[from]}`);
      await expect(page.getByText('Loading file metadata…')).toBeHidden();

      await page.getByRole('button', { name: action, exact: true }).click();
      await expect(page).toHaveURL((url) => url.pathname === `/duplicates/${seed.groupIds[to]}`);
      await expect(page).toHaveURL((url) => url.searchParams.get('returnTo') === returnTo);
      await page.getByRole('link', { name: 'Back to Documents', exact: true }).click();
      await expect(page).toHaveURL(returnTo);
    });
  }

  test('Previous stays disabled at the start of a maxConfidence-filtered queue', async ({
    page,
  }) => {
    const returnParams = 'queue=pending&maxConfidence=0.9';
    const encoded = encodeURIComponent(returnParams);
    await page.goto(`/duplicates/${seed.groupIds[1]}?returnParams=${encoded}`);

    const previousButton = page.getByRole('button', { name: 'Previous', exact: true });
    await expect(previousButton).toBeDisabled();

    await page.getByRole('button', { name: 'Skip', exact: true }).click();
    await expect(page).toHaveURL(`/duplicates/${seed.groupIds[2]}?returnParams=${encoded}`);
    await expect(previousButton).toBeEnabled();

    await previousButton.click();
    await expect(page).toHaveURL(`/duplicates/${seed.groupIds[1]}?returnParams=${encoded}`);
    await expect(previousButton).toBeDisabled();
  });
});

test.describe('Duplicate review shortcuts', () => {
  let seed: SeedResult;
  test.beforeEach(({ seedDB }) => {
    seed = seedDB();
    const db = new Database(DB_PATH);
    db.prepare("UPDATE duplicate_group SET status='pending'").run();
    db.close();
  });
  test.afterEach(({ clearDB }) => clearDB());

  test('n resolves the group and advances with the current filters', async ({ page, request }) => {
    await page.goto(`/duplicates/${seed.groupIds[0]}?returnParams=queue%3Dpending`);
    await expect(page.getByText('Loading file metadata…')).toBeHidden();
    await expect(page.getByRole('button', { name: 'Not a Duplicate', exact: true })).toBeVisible();
    await page.keyboard.press('n');
    await expect(page).toHaveURL(`/duplicates/${seed.groupIds[1]}?returnParams=queue%3Dpending`);
    expect(
      (await (await request.get(`/api/v1/duplicates/${seed.groupIds[0]}`)).json()).data.status,
    ).toBe('false_positive');
  });

  test('d only opens confirmation and typing, dialogs and modifiers block actions', async ({
    page,
    request,
  }) => {
    const db = new Database(DB_PATH);
    try {
      await page.goto(`/duplicates/${seed.groupIds[0]}`);
      await expect(page.getByText('Loading file metadata…')).toBeHidden();
      await expect(
        page.getByRole('button', { name: 'Not a Duplicate', exact: true }),
      ).toBeVisible();
      const before = db.prepare('SELECT COUNT(*) AS count FROM document').get();
      await page.evaluate(() => {
        const input = document.createElement('input');
        input.setAttribute('aria-label', 'Synthetic typing target');
        document.querySelector('main')!.append(input);
        input.focus();
      });
      await page.keyboard.type('nkds?p');
      await expect(page.getByLabel('Synthetic typing target')).toHaveValue('nkds?p');
      await page.getByLabel('Synthetic typing target').evaluate((e) => e.remove());
      for (const key of ['Control+n', 'Alt+k', 'Meta+d', 'Shift+N']) await page.keyboard.press(key);
      expect(
        (await (await request.get(`/api/v1/duplicates/${seed.groupIds[0]}`)).json()).data.status,
      ).toBe('pending');
      await expect(page.locator('dialog[open]')).toHaveCount(0);
      await page.keyboard.press('d');
      const dialog = page.getByRole('dialog', {
        name: 'Delete Non-Primary Documents',
        exact: true,
      });
      await expect(dialog).toBeVisible();
      await page.keyboard.press('n');
      await page.keyboard.press('k');
      await page.keyboard.press('s');
      expect(
        (await (await request.get(`/api/v1/duplicates/${seed.groupIds[0]}`)).json()).data.status,
      ).toBe('pending');
      expect(db.prepare('SELECT COUNT(*) AS count FROM document').get()).toEqual(before);
      expect(
        db.prepare("SELECT COUNT(*) AS count FROM job WHERE type='batch_operation'").get(),
      ).toEqual({ count: 0 });
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(dialog).not.toBeVisible();
    } finally {
      db.close();
    }
  });

  test('question mark opens help and keeps review actions inactive until closed', async ({
    page,
    request,
  }) => {
    await page.goto(`/duplicates/${seed.groupIds[0]}`);
    await expect(page.getByText('Loading file metadata…')).toBeHidden();
    await expect(
      page.getByRole('button', { name: 'Keyboard shortcuts (?)', exact: true }),
    ).toBeVisible();
    await page.keyboard.press('Shift+?');
    const help = page.getByRole('dialog', { name: 'Keyboard shortcuts', exact: true });
    await expect(help).toBeVisible();
    for (const key of ['n', 'k', 'd', 's', '1–9', 'p', '?'])
      await expect(
        help.locator('kbd').filter({ hasText: new RegExp(`^${key.replace('?', '\\?')}$`) }),
      ).toBeVisible();
    await page.keyboard.press('n');
    expect(
      (await (await request.get(`/api/v1/duplicates/${seed.groupIds[0]}`)).json()).data.status,
    ).toBe('pending');
    await page.keyboard.press('Escape');
    await expect(help).not.toBeVisible();
    await page.keyboard.press('?');
    await expect(help).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(help).not.toBeVisible();
    await page.keyboard.press('s');
    await expect(page).toHaveURL(`/duplicates/${seed.groupIds[1]}?returnParams=`);
    await page.keyboard.press('k');
    await expect(page).toHaveURL(`/duplicates/${seed.groupIds[2]}?returnParams=`);
    expect(
      (await (await request.get(`/api/v1/duplicates/${seed.groupIds[1]}`)).json()).data.status,
    ).toBe('ignored');
  });
  test('number keys select a comparison document and p persists it as primary', async ({
    page,
    request,
  }) => {
    const path = `/api/v1/duplicates/${seed.groupIds[1]}`;
    const before = (await (await request.get(path)).json()).data;
    const secondary = before.members.filter((member: { isPrimary: boolean }) => !member.isPrimary);
    await page.goto(`/duplicates/${seed.groupIds[1]}`);
    await expect(page.getByText('Loading file metadata…')).toBeHidden();
    await expect(
      page.getByRole('button', { name: 'Keyboard shortcuts (?)', exact: true }),
    ).toBeVisible();
    await page.keyboard.press('2');
    await page.keyboard.press('p');
    await expect
      .poll(
        async () =>
          (await (await request.get(path)).json()).data.members.find(
            (member: { isPrimary: boolean }) => member.isPrimary,
          ).documentId,
      )
      .toBe(secondary[1].documentId);
    await page.reload();
    const promoted = page
      .locator('table')
      .first()
      .locator('tbody tr')
      .filter({ hasText: secondary[1].title });
    await expect(promoted.getByText('Primary', { exact: true })).toBeVisible();
  });

  test('group-scoped review state resets selection and errors across group navigation', async ({
    page,
    request,
  }) => {
    const group1 = (await (await request.get(`/api/v1/duplicates/${seed.groupIds[1]}`)).json())
      .data as {
      members: Array<{ documentId: string; title: string; isPrimary: boolean }>;
    };
    const secondary = group1.members.filter((member) => !member.isPrimary);

    await page.goto(`/duplicates/${seed.groupIds[1]}`);
    await expect(page.getByText('Loading file metadata…')).toBeHidden();

    // Select the second comparison document in group 2 (3 members => 2 secondaries)
    const secondTab = page.getByRole('button', { name: secondary[1].title, exact: true });
    await secondTab.click();
    await expect(secondTab).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByText('2/2', { exact: true })).toBeVisible();

    // Trigger a member action error and a group action error on group 2
    const alerts = page.getByRole('main').getByRole('alert');
    await page.route(`**/api/v1/duplicates/${seed.groupIds[1]}/members/*`, (route) =>
      route.fulfill({ status: 500, contentType: 'application/json', body: '{}' }),
    );
    await page.getByRole('button', { name: 'Remove from Group', exact: true }).click();
    await page
      .getByRole('dialog', { name: 'Remove from Group', exact: true })
      .getByRole('button', { name: 'Remove', exact: true })
      .click();
    await expect(alerts).toContainText('Failed to remove member');

    await page.route(`**/api/v1/duplicates/${seed.groupIds[1]}/status`, (route) =>
      route.fulfill({ status: 500, contentType: 'application/json', body: '{}' }),
    );
    await page.getByRole('button', { name: 'Not a Duplicate', exact: true }).click();
    await expect(alerts.filter({ hasText: 'Failed to update status' })).toBeVisible();
    await expect(alerts.filter({ hasText: 'Failed to remove member' })).toBeVisible();
    await expect(alerts).toHaveCount(2);

    // Skip to group 3 (2 members): errors and prior secondary index must not leak
    await page.getByRole('button', { name: 'Skip', exact: true }).click();
    await expect(page).toHaveURL(`/duplicates/${seed.groupIds[2]}?returnParams=`);
    await expect(alerts).toHaveCount(0);
    await expect(
      page.getByRole('article', { name: 'Compared Document', exact: true }),
    ).toContainText('Test Document 7');

    // Navigating back to group 2 starts fresh at the first comparison document
    await page.getByRole('button', { name: 'Previous', exact: true }).click();
    await expect(page).toHaveURL(`/duplicates/${seed.groupIds[1]}?returnParams=`);
    await expect(
      page.getByRole('button', { name: secondary[0].title, exact: true }),
    ).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByText('1/2', { exact: true })).toBeVisible();
  });

  test('comparison selection tracks document ID across primary promotion and clamps on removal', async ({
    page,
    request,
  }) => {
    const db = new Database(DB_PATH);
    try {
      // Add a 4th member (Test Document 8) to group 2 so promoting a different member shifts indices
      db.prepare(
        'INSERT INTO duplicate_member (id, group_id, document_id, is_primary) VALUES (?, ?, ?, 0)',
      ).run('extra-member-doc-8', seed.groupIds[1], seed.documentIds[7]);
    } finally {
      db.close();
    }

    const group = (await (await request.get(`/api/v1/duplicates/${seed.groupIds[1]}`)).json())
      .data as {
      members: Array<{ documentId: string; title: string; isPrimary: boolean }>;
    };
    const primary = group.members.find((member) => member.isPrimary)!;
    const secondaries = group.members.filter((member) => !member.isPrimary);
    const tracked = secondaries[1];
    const promoteCandidate =
      primary.documentId < tracked.documentId ? secondaries[2] : secondaries[0];
    const expectedAfterPromoteCount = primary.documentId < tracked.documentId ? '3/3' : '1/3';
    const expectedAfterRemoveCount = primary.documentId < tracked.documentId ? '2/2' : '1/2';
    // Secondaries sort by document ID, which is random per seed, so the demoted primary can land on
    // either side of the untouched secondary once the tracked document is removed.
    const remaining = [
      primary,
      primary.documentId < tracked.documentId ? secondaries[0] : secondaries[2],
    ].sort((a, b) => (a.documentId < b.documentId ? -1 : 1));
    const expectedAfterRemoveTitle =
      primary.documentId < tracked.documentId ? remaining[1].title : remaining[0].title;

    await page.goto(`/duplicates/${seed.groupIds[1]}`);
    await expect(page.getByText('Loading file metadata…')).toBeHidden();

    // Select the middle secondary (2/3)
    const trackedTab = page.getByRole('button', { name: tracked.title, exact: true });
    await trackedTab.click();
    await expect(trackedTab).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByText('2/3', { exact: true })).toBeVisible();

    // Promote another member so the tracked document's index shifts
    const promoteRow = page
      .locator('table')
      .first()
      .locator('tbody tr')
      .filter({ hasText: promoteCandidate.title });
    await promoteRow.getByRole('button', { name: 'Set as Primary', exact: true }).click();
    await expect(trackedTab).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByText(expectedAfterPromoteCount, { exact: true })).toBeVisible();

    // Remove the selected secondary -> selection clamps to an adjacent remaining secondary
    await page.getByRole('button', { name: 'Remove from Group', exact: true }).click();
    await page
      .getByRole('dialog', { name: 'Remove from Group', exact: true })
      .getByRole('button', { name: 'Remove', exact: true })
      .click();
    await expect(
      page.getByRole('button', { name: expectedAfterRemoveTitle, exact: true }),
    ).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByText(expectedAfterRemoveCount, { exact: true })).toBeVisible();
  });

  test('skip and previous navigation are guarded while a mutation is in flight', async ({
    page,
  }) => {
    await page.goto(`/duplicates/${seed.groupIds[1]}`);
    await expect(page.getByText('Loading file metadata…')).toBeHidden();

    const skipButton = page.getByRole('button', { name: 'Skip', exact: true });
    const previousButton = page.getByRole('button', { name: 'Previous', exact: true });
    await expect(skipButton).toBeEnabled();
    await expect(previousButton).toBeEnabled();

    const primaryPending = Promise.withResolvers<void>();
    await page.route(`**/api/v1/duplicates/${seed.groupIds[1]}/primary`, async (route) => {
      await primaryPending.promise;
      await route.continue();
    });

    try {
      const requestSent = page.waitForRequest(
        (req) =>
          req.url().endsWith(`/api/v1/duplicates/${seed.groupIds[1]}/primary`) &&
          req.method() === 'PUT',
      );
      await page
        .locator('table')
        .first()
        .locator('tbody tr')
        .nth(1)
        .getByRole('button', { name: 'Set as Primary', exact: true })
        .click();
      await requestSent;

      await expect(skipButton).toBeDisabled();
      await expect(previousButton).toBeDisabled();
      await page.keyboard.press('s');
      await expect(page).toHaveURL(`/duplicates/${seed.groupIds[1]}`);
    } finally {
      primaryPending.resolve();
    }

    await expect(skipButton).toBeEnabled();
    await expect(previousButton).toBeEnabled();

    const statusPending = Promise.withResolvers<void>();
    await page.route(`**/api/v1/duplicates/${seed.groupIds[1]}/status`, async (route) => {
      await statusPending.promise;
      await route.continue();
    });

    try {
      const statusSent = page.waitForRequest(
        (req) =>
          req.url().endsWith(`/api/v1/duplicates/${seed.groupIds[1]}/status`) &&
          req.method() === 'PUT',
      );
      await page.getByRole('button', { name: 'Not a Duplicate', exact: true }).click();
      await statusSent;

      await expect(skipButton).toBeDisabled();
      await expect(previousButton).toBeDisabled();
      await page.keyboard.press('s');
      await expect(page).toHaveURL(`/duplicates/${seed.groupIds[1]}`);
    } finally {
      statusPending.resolve();
    }

    await expect(page).toHaveURL(`/duplicates/${seed.groupIds[2]}?returnParams=`);
  });
});

test.describe('Duplicate detail action safety (#1423)', () => {
  let seed: SeedResult;

  test.beforeEach(async ({ seedDB, request }) => {
    await request.post('http://localhost:18923/__control__/reset');
    seed = seedDB();
    const db = new Database(DB_PATH);
    db.prepare("UPDATE duplicate_group SET status='pending' WHERE id IN (?, ?)").run(
      seed.groupIds[0],
      seed.groupIds[1],
    );
    db.close();
  });

  test.afterEach(async ({ clearDB, request }) => {
    clearDB();
    await request.post('http://localhost:18923/__control__/reset');
  });

  test('tab switch and number keys are blocked during Paperless delete and no client cleanup strips another document', async ({
    page,
    request,
  }) => {
    const groupId = seed.groupIds[1];
    const before = (await (await request.get(`/api/v1/duplicates/${groupId}`)).json()).data;
    const primary = before.members.find((member: { isPrimary: boolean }) => member.isPrimary);
    const [firstSecondary, secondSecondary] = before.members.filter(
      (member: { isPrimary: boolean }) => !member.isPrimary,
    );

    const deleteGate = Promise.withResolvers<void>();
    const deleteStarted = Promise.withResolvers<void>();
    const deletedUrls: string[] = [];
    const cleanupCalls: unknown[] = [];

    await page.route('**/api/v1/paperless/documents/*', async (route) => {
      if (route.request().method() !== 'DELETE') return route.continue();
      deletedUrls.push(new URL(route.request().url()).pathname);
      deleteStarted.resolve();
      await deleteGate.promise;
      await route.continue();
    });

    await page.route('**/api/v1/duplicates/cleanup-document', async (route) => {
      cleanupCalls.push(route.request().postDataJSON());
      await route.continue();
    });

    await page.goto(`/duplicates/${groupId}`);
    await expect(page.getByText('Loading file metadata…')).toBeHidden();

    const firstTab = page.getByRole('button', { name: firstSecondary.title, exact: true });
    const secondTab = page.getByRole('button', { name: secondSecondary.title, exact: true });
    await expect(firstTab).toHaveAttribute('aria-pressed', 'true');
    await expect(secondTab).toHaveAttribute('aria-pressed', 'false');

    await page.getByRole('button', { name: 'Delete from Paperless', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Delete from Paperless', exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAccessibleDescription(new RegExp(firstSecondary.title));

    const observedDuringDelete: {
      secondTabDisabled: boolean;
      secondTabPressed: string | null;
    } = { secondTabDisabled: false, secondTabPressed: null };
    const refreshed = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === `/duplicates/${groupId}/__data.json` &&
        response.status() === 200,
    );
    try {
      await dialog.getByRole('button', { name: 'Delete Document', exact: true }).click();
      await deleteStarted.promise;

      observedDuringDelete.secondTabDisabled = await secondTab.isDisabled();
      await page.keyboard.press('2');
      observedDuringDelete.secondTabPressed = await secondTab.getAttribute('aria-pressed');
    } finally {
      deleteGate.resolve();
    }

    await refreshed;

    const after = (await (await request.get(`/api/v1/duplicates/${groupId}`)).json()).data;
    const remainingPaperlessIds = after.members
      .map((member: { paperlessId: number }) => member.paperlessId)
      .sort((a: number, b: number) => a - b);
    const expectedRemaining = [primary.paperlessId, secondSecondary.paperlessId].sort(
      (a: number, b: number) => a - b,
    );

    expect(deletedUrls).toEqual([`/api/v1/paperless/documents/${firstSecondary.paperlessId}`]);
    expect(remainingPaperlessIds).toEqual(expectedRemaining);
    expect(cleanupCalls).toEqual([]);
    expect(after.status).toBe('pending');
    expect(observedDuringDelete.secondTabDisabled).toBe(true);
    expect(observedDuringDelete.secondTabPressed).toBe('false');
    await expect(
      page.getByRole('button', { name: 'Remove from Group', exact: true }),
    ).toBeEnabled();
  });

  test('selection changes are blocked while Set as Primary is in flight', async ({
    page,
    request,
  }) => {
    const groupId = seed.groupIds[1];
    const before = (await (await request.get(`/api/v1/duplicates/${groupId}`)).json()).data;
    const [firstSecondary, secondSecondary] = before.members.filter(
      (member: { isPrimary: boolean }) => !member.isPrimary,
    );
    const primaryGate = Promise.withResolvers<void>();
    const primaryStarted = Promise.withResolvers<void>();

    await page.route(`**/api/v1/duplicates/${groupId}/primary`, async (route) => {
      if (route.request().method() !== 'PUT') return route.continue();
      primaryStarted.resolve();
      await primaryGate.promise;
      await route.continue();
    });

    await page.goto(`/duplicates/${groupId}`);
    await expect(page.getByText('Loading file metadata…')).toBeHidden();

    const secondTab = page.getByRole('button', { name: secondSecondary.title, exact: true });
    await expect(secondTab).toHaveAttribute('aria-pressed', 'false');

    const firstSecondaryRow = page
      .locator('table')
      .first()
      .locator('tbody tr')
      .filter({ hasText: firstSecondary.title });
    const observedDuringPrimary: {
      secondTabDisabled: boolean;
      secondTabPressed: string | null;
      removeDisabled: boolean;
    } = { secondTabDisabled: false, secondTabPressed: null, removeDisabled: false };
    try {
      await firstSecondaryRow.getByRole('button', { name: 'Set as Primary', exact: true }).click();
      await primaryStarted.promise;

      observedDuringPrimary.secondTabDisabled = await secondTab.isDisabled();
      observedDuringPrimary.removeDisabled = await page
        .getByRole('button', { name: 'Remove from Group', exact: true })
        .isDisabled();
      await page.keyboard.press('2');
      observedDuringPrimary.secondTabPressed = await secondTab.getAttribute('aria-pressed');
    } finally {
      primaryGate.resolve();
    }

    await expect(firstSecondaryRow.getByText('Primary', { exact: true })).toBeVisible();

    expect(observedDuringPrimary.secondTabDisabled).toBe(true);
    expect(observedDuringPrimary.removeDisabled).toBe(true);
    expect(observedDuringPrimary.secondTabPressed).toBe('false');
  });

  test('Remove and Delete dialogs show Paperless document IDs for identically titled documents', async ({
    page,
    request,
  }) => {
    const groupId = seed.groupIds[1];
    const db = new Database(DB_PATH);
    db.prepare('UPDATE document SET title = ? WHERE id IN (?, ?)').run(
      'Monthly Statement',
      seed.documentIds[3],
      seed.documentIds[4],
    );
    db.close();

    const before = (await (await request.get(`/api/v1/duplicates/${groupId}`)).json()).data;
    const [firstSecondary, secondSecondary] = before.members.filter(
      (member: { isPrimary: boolean }) => !member.isPrimary,
    );

    await page.goto(`/duplicates/${groupId}`);
    await expect(page.getByText('Loading file metadata…')).toBeHidden();

    for (const action of ['Remove from Group', 'Delete from Paperless'] as const) {
      await page.getByRole('button', { name: action, exact: true }).click();
      const dialog = page.getByRole('dialog', { name: action, exact: true });
      await expect(dialog).toBeVisible();
      await expect(dialog).toHaveAccessibleDescription(/Monthly Statement/);
      await expect(dialog).toHaveAccessibleDescription(
        new RegExp(`#${firstSecondary.paperlessId}\\b`),
      );
      await expect(dialog).not.toHaveAccessibleDescription(
        new RegExp(`#${secondSecondary.paperlessId}\\b`),
      );
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(dialog).toBeHidden();
    }

    await page.keyboard.press('2');
    for (const action of ['Remove from Group', 'Delete from Paperless'] as const) {
      await page.getByRole('button', { name: action, exact: true }).click();
      const dialog = page.getByRole('dialog', { name: action, exact: true });
      await expect(dialog).toBeVisible();
      await expect(dialog).toHaveAccessibleDescription(/Monthly Statement/);
      await expect(dialog).toHaveAccessibleDescription(
        new RegExp(`#${secondSecondary.paperlessId}\\b`),
      );
      await expect(dialog).not.toHaveAccessibleDescription(
        new RegExp(`#${firstSecondary.paperlessId}\\b`),
      );
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(dialog).toBeHidden();
    }
  });

  test('GroupActionBar loads a reviewed deletion preview naming kept and removed documents and submits planToken without metadata merge', async ({
    page,
  }) => {
    const groupId = seed.groupIds[0];
    const previewRequests: Array<Record<string, unknown>> = [];
    const executeRequests: Array<Record<string, unknown>> = [];

    await page.route('**/api/v1/batch/delete-non-primary/preview', async (route) => {
      previewRequests.push(route.request().postDataJSON());
      await route.continue();
    });

    await page.route('**/api/v1/batch/delete-non-primary', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      executeRequests.push(route.request().postDataJSON());
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({ data: {} }),
      });
    });

    await page.goto(`/duplicates/${groupId}`);
    await expect(page.getByText('Loading file metadata…')).toBeHidden();

    await page.getByRole('button', { name: 'Delete Duplicates', exact: true }).click();
    const dialog = page.getByRole('dialog', {
      name: 'Delete Non-Primary Documents',
      exact: true,
    });
    await expect(dialog).toBeVisible();

    await expect.poll(() => previewRequests.length).toBe(1);
    expect(previewRequests[0]).toEqual({ groupIds: [groupId] });
    await expect(dialog).toContainText('Test Document 1');
    await expect(dialog).toContainText('#1');
    await expect(dialog).toContainText('Test Document 2');
    await expect(dialog).toContainText('#2');

    const mergeCheckbox = dialog.getByLabel('Copy missing tags and metadata to the kept document');
    await expect(mergeCheckbox).not.toBeChecked();

    await dialog.getByRole('button', { name: 'Delete Documents', exact: true }).click();

    await expect.poll(() => executeRequests.length).toBe(1);
    expect(executeRequests[0]).toEqual({
      planToken: expect.any(String),
      confirm: true,
    });
    expect(executeRequests[0]).not.toHaveProperty('groupIds');
  });
});
