import AxeBuilder from '@axe-core/playwright';
import Database from 'better-sqlite3';
import { DB_PATH, expect, test } from './fixtures/test-app';

function seedAiResults(documentIds: string[]): void {
  const db = new Database(DB_PATH);
  try {
    const insert = db.prepare(`
      INSERT INTO ai_processing_result (
        id, document_id, paperless_id, provider, model, suggested_title,
        suggested_correspondent, suggested_tags_json, confidence_json,
        current_title, applied_status, applied_at, created_at
      ) VALUES (?, ?, ?, 'openai', 'e2e-model', ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    insert.run(
      'a11y-pending-one',
      documentIds[0],
      1,
      'Suggested Title One',
      'Alice Corp',
      '["finance"]',
      '{"title":0.92,"correspondent":0.88,"tags":0.85}',
      'Test Document 1',
      'pending_review',
      null,
      '2026-01-03T00:00:00.000Z',
    );
    insert.run(
      'a11y-applied-one',
      documentIds[1],
      2,
      'Applied Title Two',
      'Bob Industries',
      '["tax"]',
      '{"title":0.95}',
      'Test Document 2',
      'applied',
      '2026-01-04T00:00:00.000Z',
      '2026-01-02T00:00:00.000Z',
    );
    insert.run(
      'a11y-rejected-one',
      documentIds[2],
      3,
      'Rejected Title Three',
      null,
      null,
      '{"title":0.81}',
      'Test Document 3',
      'rejected',
      '2026-01-05T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
    );
  } finally {
    db.close();
  }
}

function seedProgressJobs(): void {
  const db = new Database(DB_PATH);
  try {
    const insert = db.prepare(`
      INSERT INTO job (
        id, type, status, progress, progress_message, started_at, created_at, public_history_key
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insert.run(
      'job-indeterminate-sync',
      'sync',
      'running',
      0,
      'Starting document sync',
      '2099-01-01T00:00:01.000Z',
      '2099-01-01T00:00:01.000Z',
      'aaaa1111bbbb2222cccc3333dddd4444',
    );
    insert.run(
      'job-determinate-analysis',
      'analysis',
      'paused',
      0.45,
      'Scoring candidate pairs',
      '2099-01-01T00:00:02.000Z',
      '2099-01-01T00:00:02.000Z',
      'eeee5555ffff6666aaaa7777bbbb8888',
    );
  } finally {
    db.close();
  }
}

test.describe('forced colours', () => {
  test.use({ forcedColors: 'active' });

  test.afterEach(({ clearDB }) => {
    clearDB();
  });

  test('progress tracks, amount, and indeterminate indicator stay visible', async ({
    page,
    seedDB,
  }) => {
    seedDB();
    seedProgressJobs();
    await page.goto('/');

    const analysis = page.getByRole('progressbar', { name: 'Analysis progress', exact: true });
    await expect(analysis).toHaveAttribute('aria-valuenow', '45');
    await expect(analysis, 'determinate progress track has a visible border').not.toHaveCSS(
      'border-top-width',
      '0px',
    );
    await expect(analysis.locator('div')).not.toHaveCSS(
      'background-color',
      await analysis.evaluate((element) => getComputedStyle(element).backgroundColor),
    );

    const sync = page.getByRole('progressbar', { name: 'Sync progress', exact: true });
    await expect(sync).not.toHaveAttribute('aria-valuenow');
    await expect(sync, 'indeterminate progress track has a visible border').not.toHaveCSS(
      'border-top-width',
      '0px',
    );
    const highlight = await page.evaluate(() => {
      const sample = document.createElement('span');
      sample.style.color = 'Highlight';
      document.body.appendChild(sample);
      const colour = getComputedStyle(sample).color;
      sample.remove();
      return colour;
    });
    const fill = await sync
      .locator('div')
      .evaluate((element) => getComputedStyle(element).backgroundImage);
    expect(fill).toContain(highlight);
  });
});

test.describe('AI history/cards, Settings tabs, and ProgressBar ARIA semantics', () => {
  test.afterEach(({ clearDB }) => {
    clearDB();
  });

  test('AI History rows preserve native table semantics, have no nested roles, and open via keyboard title button', async ({
    page,
    seedDB,
  }) => {
    const { documentIds } = seedDB();
    seedAiResults(documentIds);

    await page.goto('/ai-processing/history');
    const main = page.getByRole('main');

    await expect(main.locator('tr[role="button"]')).toHaveCount(0);
    await expect(main.locator('tr[tabindex]')).toHaveCount(0);

    const appliedRow = main.getByRole('row').filter({ hasText: 'Test Document 2' });
    await expect(appliedRow).toBeVisible();

    const nestedInteractiveCount = await main.evaluate((root) => {
      const buttons = root.querySelectorAll('button, [role="button"]');
      let nested = 0;
      for (const btn of buttons) {
        if (
          btn.querySelector(
            'button, a[href], input, select, textarea, [role="button"], [role="checkbox"]',
          )
        ) {
          nested += 1;
        }
      }
      return nested;
    });
    expect(nestedInteractiveCount).toBe(0);

    const titleButton = appliedRow.getByRole('button', { name: 'Test Document 2', exact: true });
    await titleButton.focus();
    await expect(titleButton).toBeFocused();
    await page.keyboard.press('Space');

    await expect(main.getByRole('heading', { name: 'Test Document 2', exact: true })).toBeVisible();

    const axeResults = await new AxeBuilder({ page }).analyze();
    expect(axeResults.violations).toEqual([]);
  });

  test('custom field parity: history explains a blocked apply without offering Retry Apply', async ({
    page,
    seedDB,
  }) => {
    const { documentIds } = seedDB();
    seedAiResults(documentIds);
    const db = new Database(DB_PATH);
    const storedMessage = 'Synthetic upstream detail '.repeat(40);
    try {
      db.prepare(
        `UPDATE ai_processing_result SET applied_status = 'failed', failure_type = 'document_not_found',
           error_message = ?, raw_response_json = ? WHERE id = 'a11y-pending-one'`,
      ).run(storedMessage, JSON.stringify({ fixture: 'Stored model output' }));
    } finally {
      db.close();
    }

    const navigation = await page.goto('/ai-processing/history');
    expect(await navigation?.text()).not.toContain('Synthetic upstream detail');
    const row = page.getByRole('row').filter({ hasText: 'Test Document 1' });
    await expect(row.getByText('Document not found in Paperless', { exact: true })).toBeVisible();

    const [response] = await Promise.all([
      page.waitForResponse((res) => res.url().endsWith('/api/v1/ai/results/a11y-pending-one')),
      row.getByRole('button', { name: 'Test Document 1', exact: true }).click(),
    ]);
    const payload = (await response.json()).data;
    expect(payload.errorMessage).toBe('Document not found in Paperless');
    expect(payload.rawResponseJson).toBeUndefined();
    const detail = page.getByRole('complementary', { name: 'AI result details' });
    await expect(detail.getByText('Apply Failed', { exact: true })).toBeVisible();
    await expect(
      detail.getByText('Document not found in Paperless', { exact: true }),
    ).toBeVisible();
    await expect(detail.getByRole('button', { name: 'Retry Apply', exact: true })).toHaveCount(0);
    await expect(detail.getByRole('button', { name: 'Retry Extraction', exact: true })).toHaveCount(
      0,
    );

    const preflight = await page.request.post('/api/v1/ai/results/preflight', {
      data: {
        scope: { type: 'selected_result_ids', resultIds: ['a11y-pending-one'] },
        selection: {
          title: true,
          correspondent: false,
          documentType: false,
          tags: false,
          created: false,
          processedTag: false,
          customFieldIds: [],
        },
      },
    });
    expect(preflight.status()).toBe(409);
  });

  test('custom field parity: returning from history keeps choices for selected documents on other cursor pages', async ({
    page,
    seedDB,
  }) => {
    const { documentIds } = seedDB();
    seedAiResults(documentIds);
    const db = new Database(DB_PATH);
    try {
      db.prepare(
        `INSERT INTO app_config (key, value, updated_at) VALUES ('ai.extractCustomFields', 'true', ?)`,
      ).run(new Date().toISOString());
      const suggest = db.prepare(
        `UPDATE ai_processing_result SET applied_status = 'pending_review', applied_at = NULL,
           suggested_custom_fields_json = ? WHERE id = ?`,
      );
      suggest.run(
        JSON.stringify([
          {
            fieldId: 71,
            fieldName: 'Sample reference',
            value: 'REF-1',
            confidence: 0.9,
            evidence: 'Fixture',
          },
        ]),
        'a11y-pending-one',
      );
      suggest.run(
        JSON.stringify([
          {
            fieldId: 72,
            fieldName: 'Supplier code',
            value: 'CODE-2',
            confidence: 0.9,
            evidence: 'Fixture',
          },
        ]),
        'a11y-applied-one',
      );
    } finally {
      db.close();
    }

    await page.goto('/ai-processing/review?limit=1');
    const first = page.getByRole('checkbox', { name: 'Select Test Document 1', exact: true });
    const second = page.getByRole('checkbox', { name: 'Select Test Document 2', exact: true });
    await first.check();
    await page.getByRole('button', { name: 'Next AI results' }).click();
    await second.check();
    const fields = page.getByRole('group', { name: 'Fields for selected documents' });
    const supplierCode = fields.getByRole('checkbox', { name: 'Supplier code', exact: true });
    await expect(supplierCode).toBeVisible();

    const sections = page.getByRole('navigation', { name: 'AI processing sections' });
    await sections.getByRole('link', { name: /^History\b/ }).click();
    await expect(page).toHaveURL(/\/ai-processing\/history\?limit=1$/);
    await sections.getByRole('link', { name: /^Review\b/ }).click();
    await expect(page).toHaveURL(/\/ai-processing\/review\?limit=1$/);
    await expect(first).toBeChecked();
    await expect(second).toHaveCount(0);
    await expect(page.getByText('2 selected across pages', { exact: true })).toBeVisible();
    await expect(supplierCode).toBeVisible();
    await supplierCode.check();

    const [response] = await Promise.all([
      page.waitForResponse(
        (res) =>
          res.url().endsWith('/api/v1/ai/results/preflight') && res.request().method() === 'POST',
      ),
      page.getByRole('button', { name: 'Review selected fields' }).click(),
    ]);
    expect(response.status()).toBe(200);
    expect(response.request().postDataJSON()).toMatchObject({
      scope: { type: 'selected_result_ids', resultIds: ['a11y-pending-one', 'a11y-applied-one'] },
      selection: { customFieldIds: [72] },
    });
    await page
      .getByRole('dialog', { name: 'Apply to 2 documents' })
      .getByRole('button', { name: 'Cancel', exact: true })
      .click();

    await page.getByRole('button', { name: 'Clear', exact: true }).click();
    await first.check();
    await expect(
      fields.getByRole('checkbox', { name: 'Sample reference', exact: true }),
    ).toBeVisible();
    await expect(supplierCode).toHaveCount(0);
  });

  test('Mobile AI review cards have no outer role=button or nested interactive descendants and open via keyboard', async ({
    page,
    seedDB,
  }) => {
    const { documentIds } = seedDB();
    seedAiResults(documentIds);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/ai-processing/review?queue=review');
    const main = page.getByRole('main');

    await expect(main.locator('[role="button"]')).toHaveCount(0);

    const nestedInteractiveCount = await main.evaluate((root) => {
      const buttons = root.querySelectorAll('button, [role="button"]');
      let nested = 0;
      for (const btn of buttons) {
        if (
          btn.querySelector(
            'button, a[href], input, select, textarea, [role="button"], [role="checkbox"]',
          )
        ) {
          nested += 1;
        }
      }
      return nested;
    });
    expect(nestedInteractiveCount).toBe(0);

    const titleButton = main.getByRole('button', { name: 'Test Document 1', exact: true });
    await titleButton.focus();
    await expect(titleButton).toBeFocused();
    await page.keyboard.press('Space');

    const drawerDialog = page.getByRole('dialog', { name: 'AI result details', exact: true });
    await expect(drawerDialog).toBeVisible();
    await expect(
      drawerDialog.getByRole('heading', { name: 'Test Document 1', exact: true }),
    ).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(drawerDialog).toBeHidden();
    await expect(titleButton).toBeFocused();

    await page.keyboard.press('Enter');
    await expect(drawerDialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(drawerDialog).toBeHidden();

    const axeResults = await new AxeBuilder({ page }).analyze();
    expect(axeResults.violations).toEqual([]);
  });

  test('Settings tabs expose WAI-ARIA tablist/tabpanel wiring and support ArrowRight/ArrowLeft/Home/End', async ({
    page,
    seedDB,
  }) => {
    seedDB();
    await page.goto('/settings');

    const tablist = page.getByRole('tablist', { name: 'Settings sections', exact: true });
    await expect(tablist).toBeVisible();
    expect(await tablist.evaluate((el) => el.tagName.toLowerCase())).toBe('div');

    const tabs = tablist.getByRole('tab');
    await expect(tabs).toHaveCount(6);

    const connectionTab = tablist.getByRole('tab', { name: 'Connection', exact: true });
    const dedupTab = tablist.getByRole('tab', { name: 'Deduplication', exact: true });
    const systemTab = tablist.getByRole('tab', { name: 'System & backup', exact: true });

    await expect(connectionTab).toHaveAttribute('aria-selected', 'true');
    await expect(connectionTab).toHaveAttribute('tabindex', '0');
    await expect(dedupTab).toHaveAttribute('aria-selected', 'false');
    await expect(dedupTab).toHaveAttribute('tabindex', '-1');

    // Every tab's aria-controls resolves to a tabpanel whose aria-labelledby matches the tab id
    const tabPanelLinks = await tabs.evaluateAll((elements) =>
      elements.map((tab) => {
        const tabId = tab.id;
        const panelId = tab.getAttribute('aria-controls');
        const panel = panelId ? document.getElementById(panelId) : null;
        return {
          tabId,
          panelId,
          panelRole: panel?.getAttribute('role') ?? null,
          panelLabelledBy: panel?.getAttribute('aria-labelledby') ?? null,
        };
      }),
    );
    for (const link of tabPanelLinks) {
      expect(link.tabId).toBeTruthy();
      expect(link.panelId).toBeTruthy();
      expect(link.panelRole).toBe('tabpanel');
      expect(link.panelLabelledBy).toBe(link.tabId);
    }

    // ArrowRight moves focus and activates Deduplication panel
    await connectionTab.focus();
    await page.keyboard.press('ArrowRight');
    await expect(dedupTab).toBeFocused();
    await expect(dedupTab).toHaveAttribute('aria-selected', 'true');
    await expect(dedupTab).toHaveAttribute('tabindex', '0');
    await expect(connectionTab).toHaveAttribute('tabindex', '-1');
    await expect(page.locator('#dedup')).toBeVisible();
    await expect(page.locator('#connection')).toBeHidden();

    const dedupAxe = await new AxeBuilder({ page }).analyze();
    expect(dedupAxe.violations).toEqual([]);

    // End jumps to the last tab (System & backup)
    await page.keyboard.press('End');
    await expect(systemTab).toBeFocused();
    await expect(systemTab).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#system-panel')).toBeVisible();

    // ArrowRight wraps from last tab to first tab
    await page.keyboard.press('ArrowRight');
    await expect(connectionTab).toBeFocused();
    await expect(connectionTab).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#connection')).toBeVisible();

    // ArrowLeft wraps from first tab to last tab
    await page.keyboard.press('ArrowLeft');
    await expect(systemTab).toBeFocused();
    await expect(systemTab).toHaveAttribute('aria-selected', 'true');

    // Home jumps back to the first tab
    await page.keyboard.press('Home');
    await expect(connectionTab).toBeFocused();
    await expect(connectionTab).toHaveAttribute('aria-selected', 'true');

    const finalAxe = await new AxeBuilder({ page }).analyze();
    expect(finalAxe.violations).toEqual([]);

    // Link-mode Tabs on /ai-processing remain nav links, not a button tablist
    await page.goto('/ai-processing/review');
    const aiNav = page.getByRole('navigation', { name: 'AI processing sections', exact: true });
    await expect(aiNav).toBeVisible();
    await expect(aiNav.getByRole('tab')).toHaveCount(0);
    await expect(aiNav.getByRole('link', { name: /Review/ })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  test('ProgressBar exposes named progressbar semantics for determinate and indeterminate states', async ({
    page,
    seedDB,
  }) => {
    seedDB();
    seedProgressJobs();

    // Determinate OCR Coverage bar on /documents
    await page.goto('/documents');
    const ocrProgress = page.getByRole('progressbar', { name: 'OCR Coverage', exact: true });
    await expect(ocrProgress).toBeVisible();
    await expect(ocrProgress).toHaveAttribute('aria-valuemin', '0');
    await expect(ocrProgress).toHaveAttribute('aria-valuemax', '100');
    await expect(ocrProgress).toHaveAttribute('aria-valuenow', '100');

    const docsAxe = await new AxeBuilder({ page }).analyze();
    expect(docsAxe.violations).toEqual([]);

    // Indeterminate (progress=0, animated=true) and determinate (progress=0.45) JobStatusCard bars on /
    await page.goto('/');
    const syncProgress = page.getByRole('progressbar', { name: 'Sync progress', exact: true });
    await expect(syncProgress).toBeVisible();
    await expect(syncProgress).not.toHaveAttribute('aria-valuenow');
    await expect(syncProgress).not.toHaveAttribute('aria-valuemin');
    await expect(syncProgress).not.toHaveAttribute('aria-valuemax');

    const analysisProgress = page.getByRole('progressbar', {
      name: 'Analysis progress',
      exact: true,
    });
    await expect(analysisProgress).toBeVisible();
    await expect(analysisProgress).toHaveAttribute('aria-valuemin', '0');
    await expect(analysisProgress).toHaveAttribute('aria-valuemax', '100');
    await expect(analysisProgress).toHaveAttribute('aria-valuenow', '45');

    const dashboardAxe = await new AxeBuilder({ page }).analyze();
    expect(dashboardAxe.violations).toEqual([]);
  });
});
