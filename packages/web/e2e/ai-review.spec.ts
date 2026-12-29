import { test, expect, DB_PATH } from './fixtures/test-app';
import Database from 'better-sqlite3';

const sampleReference = {
  fieldId: 71,
  fieldName: 'Sample reference',
  value: 'REF-123',
  confidence: 0.9,
  evidence: 'Fixture',
};

function seedAiReviewData(documentIds: string[]): void {
  const db = new Database(DB_PATH);
  const now = new Date().toISOString();
  db.prepare(
    `INSERT OR REPLACE INTO app_config (key, value, updated_at) VALUES ('ai.addProcessedTag', 'true', ?)`,
  ).run(now);

  const insert = db.prepare(`
    INSERT INTO ai_processing_result (
      id, document_id, paperless_id, provider, model, suggested_title,
      suggested_correspondent, suggested_tags_json, confidence_json,
      current_title, current_correspondent, current_tags_json,
      applied_status, failure_type, error_message, evidence, created_at,
      applied_at, applied_fields_json, pre_apply_title, applied_title
    ) VALUES (?, ?, ?, 'openai', 'e2e-model', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  insert.run(
    'ai-review-one',
    documentIds[0],
    1,
    'Reviewed title one',
    'Alice Corp',
    '["finance"]',
    '{"title":0.9,"correspondent":0.8,"documentType":0.7,"tags":0.9}',
    'Test Document 1',
    null,
    '["important"]',
    'pending_review',
    null,
    null,
    'Bounded evidence '.repeat(60),
    '2026-01-03T00:00:00.000Z',
    null,
    null,
    null,
    null,
  );
  insert.run(
    'ai-review-two',
    documentIds[1],
    2,
    'Reviewed title two',
    null,
    null,
    '{"title":0.7,"correspondent":0,"documentType":0,"tags":0}',
    'Test Document 2',
    null,
    null,
    'pending_review',
    null,
    null,
    'Second result',
    '2026-01-02T00:00:00.000Z',
    null,
    null,
    null,
    null,
  );
  insert.run(
    'ai-review-failure',
    documentIds[2],
    3,
    null,
    null,
    null,
    null,
    'Test Document 3',
    null,
    null,
    'failed',
    'timeout',
    'RAW_PRIVATE_UPSTREAM_EXCEPTION',
    null,
    '2026-01-01T00:00:00.000Z',
    null,
    null,
    null,
    null,
  );
  insert.run(
    'ai-review-audit',
    documentIds[3],
    4,
    'Reviewed Document 4',
    null,
    null,
    '{"title":0.9,"correspondent":0,"documentType":0,"tags":0}',
    'Test Document 4',
    null,
    null,
    'partial',
    null,
    null,
    'Applied after human review',
    '2025-12-31T00:00:00.000Z',
    '2026-01-04T00:00:00.000Z',
    '["title"]',
    'Test Document 4',
    'Reviewed Document 4',
  );
  insert.run(
    'ai-review-skipped',
    documentIds[4],
    5,
    null,
    null,
    null,
    null,
    'Test Document 5',
    null,
    null,
    'skipped',
    'no_content',
    'RAW_SKIPPED_PRIVATE_ERROR',
    null,
    '2025-12-30T00:00:00.000Z',
    null,
    null,
    null,
    null,
  );
  insert.run(
    'ai-review-rejected',
    documentIds[5],
    6,
    'Rejected title',
    null,
    null,
    '{"title":0.8,"correspondent":0,"documentType":0,"tags":0}',
    'Test Document 6',
    null,
    null,
    'rejected',
    null,
    null,
    null,
    '2025-12-29T00:00:00.000Z',
    null,
    null,
    null,
    null,
  );
  insert.run(
    'ai-review-conflict',
    documentIds[6],
    7,
    'Conflict title',
    null,
    null,
    '{"title":0.8,"correspondent":0,"documentType":0,"tags":0}',
    'Test Document 7',
    null,
    null,
    'failed',
    'review_conflict',
    'RAW_CONFLICT_PRIVATE_ERROR',
    'Conflict requires review',
    '2025-12-28T00:00:00.000Z',
    null,
    null,
    null,
    null,
  );
  db.close();
}

test.describe('unified AI review inbox', () => {
  test.beforeEach(async ({ seedDB }) => {
    const seed = seedDB();
    seedAiReviewData(seed.documentIds);
    await fetch('http://localhost:18923/__control__/reset', { method: 'POST' });
  });

  test.afterEach(async ({ clearDB }) => {
    clearDB();
  });

  test('Space selects an AI result from a narrow review card', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/ai-processing/review');
    const result = page
      .getByRole('main')
      .getByRole('checkbox', { name: 'Select Test Document 1', exact: true });
    await result.focus();
    await page.keyboard.press('Space');
    await expect(result).toBeChecked();
  });

  test('reviews explicit fields and creates a token-backed batch preview', async ({ page }) => {
    await page.goto('/ai-processing/review?queue=review&limit=20');
    const detailResponse = page.waitForResponse((response) =>
      response.url().includes('/api/v1/ai/results/ai-review-one?mode=inbox'),
    );
    await page.getByRole('row').filter({ hasText: 'Test Document 1' }).click();
    expect((await detailResponse).status()).toBe(200);

    await expect(page.getByRole('group', { name: 'Choose fields to apply' })).toBeVisible();
    await expect(page.getByRole('checkbox', { name: 'Apply title' })).toBeChecked();
    await page.getByRole('checkbox', { name: 'Apply correspondent' }).uncheck();
    await expect(page.getByRole('checkbox', { name: 'Add AI processed tag' })).not.toBeChecked();
    await expect(page.getByText('Bounded evidence '.repeat(40))).not.toBeVisible();
    await expect(page.getByText('RAW_OCR_SECRET')).not.toBeVisible();
    await expect(page.getByText('Some values were shortened for safe review.')).toBeVisible();

    const previewRequest = page.waitForRequest(
      (request) =>
        request.url().endsWith('/api/v1/ai/results/preflight') && request.method() === 'POST',
    );
    await page.keyboard.press('a');
    const request = await previewRequest;
    expect(request.postDataJSON()).toMatchObject({
      scope: { type: 'selected_result_ids', resultIds: ['ai-review-one'] },
      selection: {
        title: true,
        correspondent: false,
        processedTag: false,
      },
    });
    await expect(page.getByRole('heading', { name: 'Apply to 1 document' })).toBeVisible();
    await page.getByRole('button', { name: 'Cancel' }).click();

    await page.getByRole('button', { name: 'Close' }).click();
    await page.getByRole('checkbox', { name: 'Select Test Document 1' }).check();
    await page.getByRole('checkbox', { name: 'Select Test Document 2' }).check();
    await page
      .getByRole('group', { name: 'Fields for selected documents' })
      .getByText('Title', { exact: true })
      .click();
    const batchPreview = page.waitForRequest(
      (next) => next.url().endsWith('/api/v1/ai/results/preflight') && next.method() === 'POST',
    );
    await page.getByRole('button', { name: 'Review selected fields' }).click();
    expect((await batchPreview).postDataJSON()).toEqual({
      scope: {
        type: 'selected_result_ids',
        resultIds: ['ai-review-one', 'ai-review-two'],
      },
      selection: {
        title: true,
        correspondent: false,
        documentType: false,
        tags: false,
        created: false,
        processedTag: false,
        customFieldIds: [],
      },
      allowClearing: false,
    });
    await expect(page.getByRole('heading', { name: 'Apply to 2 documents' })).toBeVisible();
  });

  test('custom field parity: batch review keeps named choices across cursor pages', async ({
    page,
  }) => {
    const db = new Database(DB_PATH);
    try {
      db.prepare(
        `INSERT INTO app_config (key, value, updated_at) VALUES ('ai.extractCustomFields', 'true', ?)`,
      ).run(new Date().toISOString());
      const suggest = db.prepare(
        'UPDATE ai_processing_result SET suggested_custom_fields_json = ? WHERE id = ?',
      );
      suggest.run(JSON.stringify([sampleReference]), 'ai-review-one');
      suggest.run(
        JSON.stringify([
          sampleReference,
          { ...sampleReference, fieldId: 72, fieldName: 'Supplier code' },
        ]),
        'ai-review-two',
      );
    } finally {
      db.close();
    }

    await page.goto('/ai-processing/review?queue=review&limit=2');
    await page.getByRole('checkbox', { name: 'Select Test Document 1', exact: true }).check();
    const fields = page.getByRole('group', { name: 'Fields for selected documents' });
    const reference = fields.getByRole('checkbox', { name: 'Sample reference', exact: true });
    await expect(reference).toBeVisible();
    await expect(reference).not.toBeChecked();
    await reference.check();

    await page.getByRole('button', { name: 'Next AI results' }).click();
    await expect(reference).toBeChecked();
    await page.getByRole('checkbox', { name: 'Select Test Document 2', exact: true }).check();
    await expect(reference).toHaveCount(1);
    const supplierCode = fields.getByRole('checkbox', { name: 'Supplier code', exact: true });
    await expect(supplierCode).toBeVisible();
    await expect(supplierCode).not.toBeChecked();

    const preflight = page.waitForResponse(
      (res) =>
        res.url().endsWith('/api/v1/ai/results/preflight') && res.request().method() === 'POST',
    );
    await page.getByRole('button', { name: 'Review selected fields' }).click();
    const response = await preflight;
    expect(response.status()).toBe(200);
    expect(response.request().postDataJSON()).toMatchObject({
      scope: { type: 'selected_result_ids', resultIds: ['ai-review-one', 'ai-review-two'] },
      selection: { title: false, created: false, customFieldIds: [71] },
    });
    await expect(page.getByRole('dialog', { name: 'Apply to 2 documents' })).toBeVisible();
  });

  test('review preflight shows taxonomy skipped by the saved AI setting', async ({
    page,
    request,
  }) => {
    const configUrl = '/api/v1/ai/config';
    const original = (await (await request.get(configUrl)).json()).data;
    try {
      await page.goto('/settings');
      await page.getByRole('tab', { name: 'AI Processing', exact: true }).click();
      await page
        .getByRole('checkbox', { name: 'Use existing metadata only when applying suggestions' })
        .check();
      await page.getByRole('button', { name: 'Save AI Configuration', exact: true }).click();
      await expect(page.getByText('AI configuration saved', { exact: true })).toBeVisible();

      await page.goto('/ai-processing/review?queue=review');
      await page.getByRole('row').filter({ hasText: 'Test Document 1' }).click();
      await page.getByRole('checkbox', { name: 'Add AI processed tag' }).check();
      await page
        .getByRole('complementary', { name: 'AI result details' })
        .getByRole('button', { name: /^Apply \d+ fields?$/ })
        .click();
      const dialog = page.getByRole('dialog', { name: 'Apply to 1 document' });
      await expect(dialog.getByText('1 new entity will be skipped')).toBeVisible();
      await dialog.getByRole('button', { name: 'Show', exact: true }).click();
      await expect(dialog.getByText('ai-processed', { exact: true })).toBeVisible();
    } finally {
      await request.put(configUrl, { data: original });
    }
  });

  test('preserves explicit selections while paging the cursor inbox', async ({ page }) => {
    await page.goto('/ai-processing/review?queue=review&limit=2');
    await page.getByRole('checkbox', { name: 'Select Test Document 1' }).check();
    await page.getByRole('button', { name: 'Next AI results' }).click();
    await page.getByRole('checkbox', { name: 'Select Test Document 2' }).check();

    await expect(page.getByText('2 selected across pages')).toBeVisible();
    await page.getByRole('checkbox', { name: 'Select all visible AI results' }).uncheck();
    await expect(page.getByText('1 selected across pages')).toBeVisible();
    await page.getByRole('checkbox', { name: 'Select Test Document 2' }).check();
    await page.getByTitle('Reject suggestions').click();
    await expect(page.getByText('1 selected across pages')).toBeVisible();
  });

  test('targets skipped, rejected, and review-conflict documents exactly', async ({ page }) => {
    // Resolve the stable internal IDs from the local database to exercise the
    // same document-targeted links as the library.
    const db = new Database(DB_PATH);
    const rows = db
      .prepare(
        `SELECT id, title FROM document WHERE paperless_id IN (5, 6, 7) ORDER BY paperless_id`,
      )
      .all() as Array<{ id: string; title: string }>;
    db.close();

    for (const [queue, row] of [
      ['failures', rows[0]],
      ['history', rows[1]],
      ['review', rows[2]],
    ] as const) {
      await page.goto(
        `/ai-processing/review?queue=${queue}&documentId=${encodeURIComponent(row.id)}&returnTo=${encodeURIComponent('/documents?library=true')}`,
      );
      const exactResult =
        queue === 'failures'
          ? page.getByRole('button', { name: new RegExp(row.title) })
          : page.getByRole('row').filter({ hasText: row.title });
      await expect(exactResult).toHaveCount(1);
      await expect(page.getByText(/Test Document [1-4]/)).toHaveCount(0);
      await page.getByRole('link', { name: 'Return to documents' }).click();
      await expect(page).toHaveURL(/\/documents\?library=true$/);
    }
  });

  test('groups extraction failures safely and retries only the visible category', async ({
    page,
  }) => {
    await page.route('**/api/v1/ai/results/ai-review-failure/reprocess**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"data":{}}' });
    });
    await page.goto('/ai-processing/review?queue=failures&failureCategory=temporary&limit=20');

    await expect(page.getByRole('heading', { name: 'Temporary service issue' })).toBeVisible();
    await expect(page.getByText('RAW_PRIVATE_UPSTREAM_EXCEPTION')).not.toBeVisible();
    const retry = page.waitForRequest((request) =>
      request.url().includes('ai-review-failure/reprocess'),
    );
    await page.getByRole('button', { name: 'Retry visible' }).click();
    await retry;
    await expect(page.getByText('Extraction retried successfully')).toBeVisible();
  });

  test('shows audit data and executes a reviewed revert from a mobile viewport', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await fetch('http://localhost:18923/api/documents/4/', {
      method: 'PATCH',
      headers: {
        Authorization: 'Token test-token-e2e',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ title: 'Reviewed Document 4' }),
    });
    await page.goto('/ai-processing/review?queue=history&limit=20');
    const detailResponse = page.waitForResponse((response) =>
      response.url().includes('/api/v1/ai/results/ai-review-audit?mode=inbox'),
    );
    await page.getByRole('button', { name: 'Test Document 4', exact: true }).click();
    expect((await detailResponse).status()).toBe(200);

    await expect(page.getByRole('heading', { name: 'Apply Audit' })).toBeVisible();
    await expect(page.getByText('title', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Revert selected audited fields' }).click();

    await expect
      .poll(async () => {
        const response = await fetch('http://localhost:18923/api/documents/4/', {
          headers: { Authorization: 'Token test-token-e2e' },
        });
        return ((await response.json()) as { title: string }).title;
      })
      .toBe('Test Document 4');
  });

  test('keeps keyboard mutations aligned with drawer eligibility', async ({ page }) => {
    const mutationRequests: string[] = [];
    page.on('request', (request) => {
      if (
        request.method() === 'POST' &&
        (request.url().includes('/preflight') || request.url().includes('/reject'))
      ) {
        mutationRequests.push(request.url());
      }
    });

    await page.goto('/ai-processing/review?queue=failures&documentId=');
    await page.getByRole('button', { name: /Test Document 3/ }).click();
    await page.keyboard.press('a');
    await page.keyboard.press('r');
    await page.keyboard.press('/');
    await expect(page.getByRole('textbox', { name: 'Search documents' })).toBeFocused();
    expect(mutationRequests).toEqual([]);

    const db = new Database(DB_PATH);
    const historyId = db.prepare('SELECT id FROM document WHERE paperless_id = 4').pluck().get();
    const conflictId = db.prepare('SELECT id FROM document WHERE paperless_id = 7').pluck().get();
    db.close();

    await page.goto(
      `/ai-processing/review?queue=history&documentId=${encodeURIComponent(String(historyId))}`,
    );
    await page.getByRole('row').filter({ hasText: 'Test Document 4' }).click();
    await page.keyboard.press('a');
    await page.keyboard.press('r');
    await page.keyboard.press('j');
    expect(mutationRequests).toEqual([]);

    await page.goto(
      `/ai-processing/review?queue=review&documentId=${encodeURIComponent(String(conflictId))}`,
    );
    await page.getByRole('row').filter({ hasText: 'Test Document 7' }).click();
    await expect(page.getByRole('checkbox', { name: 'Apply title' })).toBeVisible();
    const preflight = page.waitForResponse(
      (response) => response.request().method() === 'POST' && response.url().endsWith('/preflight'),
    );
    await page.keyboard.press('a');
    expect((await preflight).status()).toBe(200);
    await expect(page.getByRole('heading', { name: 'Apply to 1 document' })).toBeVisible();
  });

  test('shows current and suggested document date, applies only when selected, and never preselects date in bulk apply', async ({
    page,
  }) => {
    const db = new Database(DB_PATH);
    db.prepare(
      `UPDATE ai_processing_result
       SET current_created = '2024-01-01', suggested_created = '2024-03-15',
           confidence_json = '{"title":0.9,"correspondent":0.8,"documentType":0.7,"tags":0.9,"created":0.95}'
       WHERE id = 'ai-review-one'`,
    ).run();
    db.close();

    await page.goto('/ai-processing/review?queue=review&limit=20');
    const detailResponse = page.waitForResponse((response) =>
      response.url().includes('/api/v1/ai/results/ai-review-one?mode=inbox'),
    );
    await page.getByRole('row').filter({ hasText: 'Test Document 1' }).click();
    expect((await detailResponse).status()).toBe(200);

    const fieldGroup = page.getByRole('group', { name: 'Choose fields to apply' });
    await expect(fieldGroup).toContainText('Current: 2024-01-01');
    await expect(fieldGroup).toContainText('Suggested: 2024-03-15');
    const dateCheckbox = page.getByRole('checkbox', { name: 'Apply document date', exact: true });
    await expect(dateCheckbox).toBeChecked();

    // Unchecking document date excludes it from the single apply preflight payload
    await dateCheckbox.uncheck();
    const withoutDateReq = page.waitForRequest(
      (req) => req.url().endsWith('/api/v1/ai/results/preflight') && req.method() === 'POST',
    );
    await page.getByRole('button', { name: /Apply \d+ field/ }).click();
    expect((await withoutDateReq).postDataJSON().selection.created).toBe(false);
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();

    // Checking only document date applies the date to Paperless
    await page.getByRole('checkbox', { name: 'Apply title', exact: true }).uncheck();
    await page.getByRole('checkbox', { name: 'Apply correspondent', exact: true }).uncheck();
    await page.getByRole('checkbox', { name: 'Apply tags', exact: true }).uncheck();
    await dateCheckbox.check();

    const withDateReq = page.waitForRequest(
      (req) => req.url().endsWith('/api/v1/ai/results/preflight') && req.method() === 'POST',
    );
    await page.getByRole('button', { name: 'Apply 1 field', exact: true }).click();
    expect((await withDateReq).postDataJSON().selection.created).toBe(true);
    await expect(page.getByRole('heading', { name: 'Apply to 1 document' })).toBeVisible();
    await page.getByRole('button', { name: 'Apply 1 document', exact: true }).click();

    await expect
      .poll(async () => {
        const res = await fetch('http://localhost:18923/api/documents/1/', {
          headers: { Authorization: 'Token test-token-e2e' },
        });
        return ((await res.json()) as { created: string }).created;
      })
      .toBe('2024-03-15T00:00:00Z');

    // Bulk apply never preselects document date
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByRole('checkbox', { name: 'Select Test Document 2', exact: true }).check();
    const bulkGroup = page.getByRole('group', { name: 'Fields for selected documents' });
    await expect(
      bulkGroup.getByRole('checkbox', { name: 'Document date', exact: true }),
    ).not.toBeChecked();
  });

  test('custom field parity: history shows title and custom values in a mobile sheet', async ({
    page,
  }) => {
    const longReference = 'ref-'.repeat(5) + 'a'.repeat(280);
    const db = new Database(DB_PATH);
    try {
      db.prepare(
        'UPDATE ai_processing_result SET suggested_custom_fields_json = ? WHERE id = ?',
      ).run(JSON.stringify([{ ...sampleReference, value: longReference }]), 'ai-review-audit');
    } finally {
      db.close();
    }

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/ai-processing/history');
    const rowButton = page.getByRole('button', { name: 'Test Document 4', exact: true });
    await rowButton.press('Enter');
    const sheet = page.getByRole('dialog', { name: 'AI result details' });
    await expect(sheet).toBeVisible();
    await expect(sheet.getByText('Reviewed Document 4', { exact: true })).toBeVisible();
    await expect(sheet.getByText('Sample reference', { exact: true })).toBeVisible();
    await expect(sheet.getByText(longReference, { exact: true })).toBeVisible();
    await expect
      .poll(() =>
        sheet.evaluate((dialog) => {
          const rect = dialog.getBoundingClientRect();
          return (
            rect.bottom === window.innerHeight &&
            rect.width === window.innerWidth &&
            dialog.scrollWidth <= dialog.clientWidth &&
            document.documentElement.scrollWidth <= window.innerWidth
          );
        }),
      )
      .toBe(true);
    await page.keyboard.press('Escape');
    await expect(sheet).toBeHidden();
    await expect(rowButton).toBeFocused();

    await page.setViewportSize({ width: 1280, height: 844 });
    await rowButton.click();
    await expect(page.getByRole('complementary', { name: 'AI result details' })).toBeVisible();
    await expect(sheet).toBeHidden();
  });

  test('custom field parity: a custom-field-only failure retries apply with the suggested ID', async ({
    page,
  }) => {
    const db = new Database(DB_PATH);
    try {
      db.prepare(
        `UPDATE ai_processing_result SET suggested_title = NULL, suggested_custom_fields_json = ?
         WHERE id = 'ai-review-conflict'`,
      ).run(JSON.stringify([sampleReference]));
    } finally {
      db.close();
    }
    await page.route('**/api/v1/ai/results/ai-review-conflict/apply', (route) =>
      route.fulfill({ status: 409, json: {} }),
    );

    await page.goto('/ai-processing/history?status=failed');
    await page.getByRole('button', { name: 'Test Document 7', exact: true }).click();
    const detail = page.getByRole('complementary', { name: 'AI result details' });
    await expect(detail.getByText('Apply Failed', { exact: true })).toBeVisible();
    await expect(detail.getByRole('button', { name: 'Retry Extraction', exact: true })).toHaveCount(
      0,
    );
    const preflight = page.waitForResponse(
      (res) =>
        res.url().endsWith('/api/v1/ai/results/preflight') && res.request().method() === 'POST',
    );
    await detail.getByRole('button', { name: 'Retry Apply', exact: true }).click();
    const response = await preflight;
    expect(response.status()).toBe(200);
    expect(response.request().postDataJSON()).toMatchObject({
      scope: { type: 'selected_result_ids', resultIds: ['ai-review-conflict'] },
      selection: { created: false, customFieldIds: [71] },
      allowClearing: false,
    });
  });

  test('reverts a date-only applied result from the AI history page using a reviewed revert plan', async ({
    page,
  }) => {
    const db = new Database(DB_PATH);
    db.prepare(
      `UPDATE ai_processing_result
       SET applied_status = 'partial',
           applied_fields_json = '["created"]',
           current_created = '2024-04-01',
           suggested_created = '2024-05-20',
           pre_apply_title = NULL,
           pre_apply_correspondent_name = NULL,
           pre_apply_created = '2024-04-01',
           applied_created = '2024-05-20'
       WHERE id = 'ai-review-audit'`,
    ).run();
    db.close();

    await fetch('http://localhost:18923/api/documents/4/', {
      method: 'PATCH',
      headers: {
        Authorization: 'Token test-token-e2e',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ created_date: '2024-05-20' }),
    });

    await page.goto('/ai-processing/history');
    const detailResponse = page.waitForResponse((response) =>
      response.url().endsWith('/api/v1/ai/results/ai-review-audit'),
    );
    await page.getByRole('row').filter({ hasText: 'Test Document 4' }).click();
    expect((await detailResponse).status()).toBe(200);

    const previewReq = page.waitForRequest(
      (req) =>
        req.url().endsWith('/api/v1/ai/results/ai-review-audit/revert/preview') &&
        req.method() === 'POST',
    );
    const revertReq = page.waitForRequest(
      (req) =>
        req.url().endsWith('/api/v1/ai/results/ai-review-audit/revert') && req.method() === 'POST',
    );

    await page.getByRole('button', { name: 'Revert changes', exact: true }).click();

    expect((await previewReq).postDataJSON()).toEqual({
      selection: {
        title: false,
        correspondent: false,
        documentType: false,
        tags: false,
        created: true,
        processedTag: false,
        customFieldIds: [],
      },
    });
    expect(typeof (await revertReq).postDataJSON().planToken).toBe('string');

    await expect
      .poll(async () => {
        const res = await fetch('http://localhost:18923/api/documents/4/', {
          headers: { Authorization: 'Token test-token-e2e' },
        });
        return ((await res.json()) as { created: string }).created;
      })
      .toBe('2024-04-01T00:00:00Z');
  });

  test('retries apply from the AI history page using a reviewed apply plan and SSE without preselecting date', async ({
    page,
  }) => {
    const db = new Database(DB_PATH);
    db.prepare(
      `UPDATE ai_processing_result
       SET suggested_created = '2024-09-15'
       WHERE id = 'ai-review-conflict'`,
    ).run();
    db.close();

    await page.goto('/ai-processing/history');
    const allFilter = page.getByRole('button', { name: 'All', exact: true });
    const failedFilter = page.getByRole('button', { name: 'Failed', exact: true });
    const conflictRow = page.getByRole('row').filter({ hasText: /Test Document 7|Conflict title/ });
    await expect(allFilter).toHaveAttribute('aria-pressed', 'true');
    await expect(conflictRow).toHaveCount(0);

    await failedFilter.click();
    await expect(failedFilter).toHaveAttribute('aria-pressed', 'true');
    const detailResponse = page.waitForResponse((response) =>
      response.url().endsWith('/api/v1/ai/results/ai-review-conflict'),
    );
    await page.getByRole('row').filter({ hasText: 'Test Document 7' }).click();
    expect((await detailResponse).status()).toBe(200);

    const preflightReq = page.waitForRequest(
      (req) => req.url().endsWith('/api/v1/ai/results/preflight') && req.method() === 'POST',
    );
    const applyReq = page.waitForRequest(
      (req) =>
        req.url().endsWith('/api/v1/ai/results/ai-review-conflict/apply') &&
        req.method() === 'POST',
    );
    const applyRes = page.waitForResponse(
      (res) =>
        res.url().endsWith('/api/v1/ai/results/ai-review-conflict/apply') &&
        res.request().method() === 'POST',
    );

    await page.getByRole('button', { name: 'Retry Apply', exact: true }).click();

    expect((await preflightReq).postDataJSON()).toEqual({
      scope: { type: 'selected_result_ids', resultIds: ['ai-review-conflict'] },
      selection: {
        title: true,
        correspondent: true,
        documentType: true,
        tags: true,
        created: false,
        processedTag: false,
        customFieldIds: [],
      },
      allowClearing: false,
    });

    const applyPayload = (await applyReq).postDataJSON() as Record<string, unknown>;
    expect(typeof applyPayload.planToken).toBe('string');
    expect(applyPayload).not.toHaveProperty('fields');
    expect((await applyRes).status()).toBe(202);

    await expect(page.getByText('Applied 1 result')).toBeVisible();
    await expect(page.getByRole('complementary', { name: 'AI result details' })).toHaveCount(0);
    await expect(failedFilter).toHaveAttribute('aria-pressed', 'true');
    await expect(conflictRow).toHaveCount(0);

    await allFilter.click();
    await expect(allFilter).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('row').filter({ hasText: 'Conflict title' })).toContainText(
      /Partial/i,
    );

    await expect
      .poll(async () => {
        const res = await fetch('http://localhost:18923/api/documents/7/', {
          headers: { Authorization: 'Token test-token-e2e' },
        });
        const doc = (await res.json()) as { title: string; created: string };
        return { title: doc.title, created: doc.created };
      })
      .toEqual({
        title: 'Conflict title',
        created: '2024-07-01T00:00:00Z',
      });
  });

  test('shows an error toast and re-enables Retry Apply when reviewed apply preview returns 409', async ({
    page,
  }) => {
    await page.route('**/api/v1/ai/results/preflight', async (route) => {
      await route.fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify({
          error: {
            code: 'CONFLICT',
            message: 'The request conflicts with the current state',
          },
        }),
      });
    });

    await page.goto('/ai-processing/history?status=failed');
    const alerts = page.getByRole('alert');
    await expect(alerts).toHaveText('');
    const liveRegion = await alerts.elementHandle();
    const detailResponse = page.waitForResponse((response) =>
      response.url().endsWith('/api/v1/ai/results/ai-review-conflict'),
    );
    await page.getByRole('row').filter({ hasText: 'Test Document 7' }).click();
    expect((await detailResponse).status()).toBe(200);

    const retryButton = page.getByRole('button', { name: 'Retry Apply', exact: true });
    await retryButton.click();

    await expect(
      page.getByText('The request conflicts with the current state', { exact: true }),
    ).toBeVisible();
    await expect(alerts).toHaveText('The request conflicts with the current state');
    expect(await alerts.evaluate((node, original) => node === original, liveRegion)).toBe(true);
    await expect(retryButton).toBeEnabled();
  });

  test('previews and applies inline edits, refuses invalid overrides at preflight, and leaves nothing changed on cancel', async ({
    page,
  }) => {
    const db = new Database(DB_PATH);
    db.prepare(
      `UPDATE ai_processing_result
       SET suggested_document_type = 'Invoice',
           suggested_created = '2024-03-15',
           confidence_json = '{"title":0.9,"correspondent":0.8,"documentType":0.7,"tags":0.9,"created":0.95}'
       WHERE id = 'ai-review-one'`,
    ).run();
    db.close();

    await page.goto('/ai-processing/review?queue=review&limit=20');
    await page.getByRole('row').filter({ hasText: 'Test Document 1' }).click();

    const drawer = page.getByRole('complementary', { name: 'AI result details' });
    const titleInput = drawer.getByRole('textbox', { name: 'Edit title', exact: true });
    await expect(titleInput).toHaveValue('Reviewed title one');

    // Leaving without applying changes nothing
    await titleInput.fill('Discarded Draft Title');
    await drawer.getByRole('button', { name: /^Apply \d+ fields?$/ }).click();
    const preflightDialog = page.getByRole('dialog', { name: 'Apply to 1 document' });
    await expect(preflightDialog.getByText('Discarded Draft Title')).toBeVisible();
    await preflightDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await drawer.getByRole('button', { name: 'Close', exact: true }).click();

    await page.reload();
    await page.getByRole('row').filter({ hasText: 'Test Document 1' }).click();
    await expect(drawer.getByRole('textbox', { name: 'Edit title', exact: true })).toHaveValue(
      'Reviewed title one',
    );

    // Invalid override value is refused at preflight
    const dateInput = drawer.getByRole('textbox', { name: 'Edit document date', exact: true });
    await dateInput.fill('2026-02-30');
    const invalidPreflight = page.waitForResponse(
      (res) =>
        res.url().endsWith('/api/v1/ai/results/preflight') && res.request().method() === 'POST',
    );
    await drawer.getByRole('button', { name: /^Apply \d+ fields?$/ }).click();
    expect((await invalidPreflight).status()).toBe(400);
    await expect(page.getByText('Document date must be a valid YYYY-MM-DD date')).toBeVisible();
    await expect(preflightDialog).toBeHidden();

    // Reset restores the original suggestion, then valid edits preview and apply exactly
    await drawer.getByRole('button', { name: 'Reset document date', exact: true }).click();
    await expect(dateInput).toHaveValue('2024-03-15');

    await titleInput.fill('Manually Edited Title');
    await drawer
      .getByRole('textbox', { name: 'Edit correspondent', exact: true })
      .fill('Bob Industries');
    await drawer.getByRole('textbox', { name: 'Edit document type', exact: true }).fill('Receipt');
    await drawer.getByRole('button', { name: 'Remove tag finance', exact: true }).click();
    const addTagInput = drawer.getByRole('textbox', { name: 'Add tag', exact: true });
    await addTagInput.fill('tax');
    await addTagInput.press('Enter');
    await addTagInput.fill('important');
    await addTagInput.press('Enter');
    await dateInput.fill('2024-06-20');

    await drawer.getByRole('button', { name: /^Apply \d+ fields?$/ }).click();
    await expect(preflightDialog).toBeVisible();
    await expect(preflightDialog.getByText('Manually Edited Title')).toBeVisible();
    await expect(preflightDialog.getByText('Bob Industries')).toBeVisible();
    await expect(preflightDialog.getByText('2024-06-20')).toBeVisible();
    await preflightDialog.getByRole('button', { name: 'Apply 1 document', exact: true }).click();

    await expect
      .poll(async () => {
        const res = await fetch('http://localhost:18923/api/documents/1/', {
          headers: { Authorization: 'Token test-token-e2e' },
        });
        const doc = (await res.json()) as {
          title: string;
          correspondent: number | null;
          document_type: number | null;
          tags: number[];
          created: string;
        };
        return {
          title: doc.title,
          correspondent: doc.correspondent,
          document_type: doc.document_type,
          tags: doc.tags,
          created: doc.created,
        };
      })
      .toEqual({
        title: 'Manually Edited Title',
        correspondent: 2,
        document_type: 2,
        tags: [2, 3],
        created: '2024-06-20T00:00:00Z',
      });

    const verifyDb = new Database(DB_PATH);
    try {
      const row = verifyDb
        .prepare(
          'SELECT suggested_title, applied_status, feedback_json FROM ai_processing_result WHERE id = ?',
        )
        .get('ai-review-one') as {
        suggested_title: string;
        applied_status: string;
        feedback_json: string;
      };
      expect(row.suggested_title).toBe('Reviewed title one');
      expect(row.applied_status).toBe('applied');
      expect(row.feedback_json).toContain('"action":"corrected"');
    } finally {
      verifyDb.close();
    }
  });
});
