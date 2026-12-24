import Database from 'better-sqlite3';
import { test, expect, DB_PATH } from './fixtures/test-app';

test.describe('Job history', () => {
  test.beforeEach(async ({ seedDB }) => {
    seedDB();
    const db = new Database(DB_PATH);
    const insert = db.prepare(
      `INSERT INTO job (
         id, type, status, progress, attempt, created_at, public_history_key
       ) VALUES (?, ?, ?, 1, 0, ?, ?)`,
    );
    db.transaction(() => {
      for (let index = 0; index < 60; index += 1) {
        insert.run(
          `history-${String(index).padStart(2, '0')}`,
          index % 2 === 0 ? 'sync' : 'analysis',
          index % 3 === 0 ? 'failed' : 'completed',
          '2026-07-23T12:00:00.000Z',
          index.toString(16).padStart(32, '0'),
        );
      }
    })();
    db.close();
  });

  test.afterEach(async ({ clearDB }) => {
    clearDB();
  });

  test('keeps filters in the URL and advances through stable cursor pages', async ({ page }) => {
    await page.goto('/jobs?type=sync&status=completed&pageSize=10');

    await expect(page.getByLabel('Type')).toHaveValue('sync');
    await expect(page.getByLabel('Status')).toHaveValue('completed');
    await expect(page.getByLabel('Jobs per page')).toHaveValue('10');
    const firstPageIds = await page
      .locator('[data-job-key]')
      .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-job-key')));
    expect(firstPageIds).toHaveLength(10);

    const next = page.getByRole('link', { name: 'Next page' });
    await expect(next).toHaveAttribute('href', /type=sync/);
    await expect(next).toHaveAttribute('href', /status=completed/);
    await expect(next).toHaveAttribute('href', /pageSize=10/);
    await expect(next).toHaveAttribute('href', /cursor=/);
    await next.click();
    await page.waitForURL(/cursor=/);

    const secondPageIds = await page
      .locator('[data-job-key]')
      .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-job-key')));
    expect(secondPageIds).toHaveLength(10);
    expect(secondPageIds.some((id) => firstPageIds.includes(id))).toBe(false);

    await page.getByLabel('Status').selectOption('failed');
    await expect(page).toHaveURL(/status=failed/);
    await expect(page).not.toHaveURL(/cursor=/);
  });

  test('filter controls are keyboard reachable and the mobile view does not overflow', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/jobs?pageSize=10');

    await page.getByLabel('Type').focus();
    await expect(page.getByLabel('Type')).toBeFocused();
    await expect(page.getByRole('option', { name: 'Paused' })).toHaveCount(1);
    await page.keyboard.press('Tab');
    await expect(page.getByLabel('Status')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.getByLabel('Jobs per page')).toBeFocused();

    const dimensions = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.clientWidth);
  });

  test('announces cleanup results from the full safe aggregate', async ({ page }) => {
    await page.goto('/jobs?status=pending&pageSize=10');
    const clear = page.getByRole('button', { name: 'Clear History' });
    await expect(clear).toBeEnabled();
    await clear.click();
    await page.getByRole('button', { name: 'Clear finished jobs', exact: true }).click();

    await expect(page.getByRole('status')).toContainText(/Cleared \d+ jobs/);
  });

  test('cursor API exposes only the bounded public job projection', async ({ request }) => {
    const response = await request.get('/api/v1/jobs?pageSize=10');
    expect(response.status()).toBe(200);
    const body = await response.json();

    expect(body.meta.counts.clearable).toBeGreaterThan(0);
    expect(body.data.length).toBeGreaterThan(0);
    for (const item of body.data) {
      // controls and failureSummary added per #1300 AC4; private fields remain excluded.
      expect(Object.keys(item).sort()).toEqual([
        'completedAt',
        'controls',
        'createdAt',
        'failureSummary',
        'key',
        'progress',
        'startedAt',
        'status',
        'type',
      ]);
      if (item.status === 'failed') {
        expect(item.failureSummary).toEqual({
          category: 'unknown',
          summary: 'Job failed. Check server logs for details.',
        });
      } else {
        expect(item.failureSummary).toBeNull();
      }
    }
    expect(JSON.stringify(body.data)).not.toContain('resultJson');
    expect(JSON.stringify(body.data)).not.toContain('errorMessage');
    expect(JSON.stringify(body.data)).not.toContain('progressMessage');
    const serialized = JSON.stringify(body);
    const decodedCursor = Buffer.from(body.meta.nextCursor, 'base64url').toString('utf8');
    expect(Object.keys(JSON.parse(decodedCursor))).toEqual(['key']);
    expect(decodedCursor).not.toContain('history-');
    expect(serialized).not.toContain('history-');
  });

  test('shows safe failure summaries without exposing raw worker errors', async ({
    page,
    clearDB,
  }) => {
    clearDB();
    const db = new Database(DB_PATH);
    const insert = db.prepare(
      `INSERT INTO job (
         id, type, status, progress, attempt, error_message, terminal_reason, created_at, public_history_key
       ) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)`,
    );
    const keys = {
      auth: 'a'.repeat(32),
      connection: 'b'.repeat(32),
      unknown: 'c'.repeat(32),
      completed: 'd'.repeat(32),
    };
    db.transaction(() => {
      insert.run(
        'fail-auth',
        'ai_processing',
        'failed',
        0.2,
        'OpenAI 401 Unauthorized: Bearer sk-secret-e2e-token-999 at https://internal-host.invalid/v1',
        'automated_retry_not_allowed',
        '2026-07-24T12:04:00.000Z',
        keys.auth,
      );
      insert.run(
        'fail-conn',
        'sync',
        'failed',
        0.5,
        'Paperless network timeout connecting to http://upstream.example.invalid:8000/api/documents/',
        'automated_retry_exhausted',
        '2026-07-24T12:03:00.000Z',
        keys.connection,
      );
      insert.run(
        'fail-raw',
        'analysis',
        'failed',
        0.1,
        'Error: ENOENT /var/lib/paperless/private.pdf\n    at Worker (/app/src/worker.ts:42:5)',
        null,
        '2026-07-24T12:02:00.000Z',
        keys.unknown,
      );
      insert.run(
        'ok-done',
        'sync',
        'completed',
        1,
        null,
        null,
        '2026-07-24T12:01:00.000Z',
        keys.completed,
      );
    })();
    db.close();

    await page.goto('/jobs?pageSize=10');

    await expect(
      page.locator(`[data-job-key="${keys.auth}"] [data-testid="job-failure-summary"]`),
    ).toHaveText('Authentication or credentials error.');
    await expect(
      page.locator(`[data-job-key="${keys.connection}"] [data-testid="job-failure-summary"]`),
    ).toHaveText('Connection or upstream service error; automatic retries exhausted.');
    await expect(
      page.locator(`[data-job-key="${keys.unknown}"] [data-testid="job-failure-summary"]`),
    ).toHaveText('Job failed. Check server logs for details.');
    await expect(
      page.locator(`[data-job-key="${keys.completed}"] [data-testid="job-failure-summary"]`),
    ).toHaveCount(0);

    const pageText = await page.locator('main').innerText();
    for (const rawSecret of [
      'sk-secret-e2e-token-999',
      'internal-host.invalid',
      'upstream.example.invalid',
      '/var/lib/paperless/private.pdf',
      '/app/src/worker.ts',
    ]) {
      expect(pageText).not.toContain(rawSecret);
    }
  });

  test('renders status-valid controls and executes pause, resume, confirmed cancel, and dismiss', async ({
    page,
    clearDB,
  }) => {
    clearDB();
    const db = new Database(DB_PATH);
    const keys = {
      pending: '1'.repeat(32),
      running: '2'.repeat(32),
      paused: '3'.repeat(32),
      completed: '4'.repeat(32),
      cancelled: '5'.repeat(32),
      failedPlain: '6'.repeat(32),
      failedDeadLetter: '7'.repeat(32),
    };
    const insertJob = db.prepare(
      `INSERT INTO job (
         id, type, status, progress, attempt, error_message, terminal_reason, created_at, public_history_key
       ) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)`,
    );
    const insertIntent = db.prepare(
      `INSERT INTO dispatch_intent (
         id, task, operation, job_id, trigger_kind, status, attempt_count, terminal_reason, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'manual', ?, 0, ?, ?, ?)`,
    );
    db.transaction(() => {
      insertJob.run(
        'ctrl-failed-dl',
        'ai_processing',
        'failed',
        0.1,
        'OpenAI 401 Unauthorized',
        'automated_retry_not_allowed',
        '2026-07-24T12:07:00.000Z',
        keys.failedDeadLetter,
      );
      insertIntent.run(
        'intent-dl',
        'ai_processing',
        'ai_processing',
        'ctrl-failed-dl',
        'dead_letter',
        'automated_retry_not_allowed',
        '2026-07-24T12:07:00.000Z',
        '2026-07-24T12:07:00.000Z',
      );
      insertJob.run(
        'ctrl-pending',
        'analysis',
        'pending',
        0,
        null,
        null,
        '2026-07-24T12:06:00.000Z',
        keys.pending,
      );
      insertJob.run(
        'ctrl-running',
        'sync',
        'running',
        0.4,
        null,
        null,
        '2026-07-24T12:05:00.000Z',
        keys.running,
      );
      insertJob.run(
        'ctrl-paused',
        'batch_operation',
        'paused',
        0.5,
        null,
        null,
        '2026-07-24T12:04:00.000Z',
        keys.paused,
      );
      insertJob.run(
        'ctrl-completed',
        'sync',
        'completed',
        1,
        null,
        null,
        '2026-07-24T12:03:00.000Z',
        keys.completed,
      );
      insertJob.run(
        'ctrl-cancelled',
        'analysis',
        'cancelled',
        0.2,
        null,
        null,
        '2026-07-24T12:02:00.000Z',
        keys.cancelled,
      );
      insertJob.run(
        'ctrl-failed-plain',
        'analysis',
        'failed',
        0.3,
        'unexpected failure',
        null,
        '2026-07-24T12:01:00.000Z',
        keys.failedPlain,
      );
    })();
    db.close();

    await page.goto('/jobs?pageSize=10');

    // The floating Activity overlay stays hidden on /jobs so it cannot occlude row controls.
    await expect(page.getByRole('region', { name: 'Activity' })).toHaveCount(0);

    // Pending: Cancel only
    const pendingRow = page.locator(`[data-job-key="${keys.pending}"]`);
    await expect(pendingRow.getByRole('button', { name: /Cancel/ })).toBeVisible();
    await expect(
      pendingRow.getByRole('button', { name: /Pause|Resume|Retry|Dismiss/ }),
    ).toHaveCount(0);

    // Running: Pause + Cancel
    const runningRow = page.locator(`[data-job-key="${keys.running}"]`);
    await expect(runningRow.getByRole('button', { name: /Pause/ })).toBeVisible();
    await expect(runningRow.getByRole('button', { name: /Cancel/ })).toBeVisible();
    await expect(runningRow.getByRole('button', { name: /Resume|Retry|Dismiss/ })).toHaveCount(0);

    // Paused: Resume + Cancel
    const pausedRow = page.locator(`[data-job-key="${keys.paused}"]`);
    await expect(pausedRow.getByRole('button', { name: /Resume/ })).toBeVisible();
    await expect(pausedRow.getByRole('button', { name: /Cancel/ })).toBeVisible();
    await expect(pausedRow.getByRole('button', { name: /Pause|Retry|Dismiss/ })).toHaveCount(0);

    // Completed, cancelled, and non-dead-letter failed rows: no control buttons
    await expect(page.locator(`[data-job-key="${keys.completed}"] button`)).toHaveCount(0);
    await expect(page.locator(`[data-job-key="${keys.cancelled}"] button`)).toHaveCount(0);
    await expect(page.locator(`[data-job-key="${keys.failedPlain}"] button`)).toHaveCount(0);

    // Dead-letter failed row: Retry + Dismiss only
    const dlRow = page.locator(`[data-job-key="${keys.failedDeadLetter}"]`);
    await expect(dlRow.getByRole('button', { name: /Retry/ })).toBeVisible();
    await expect(dlRow.getByRole('button', { name: /Dismiss/ })).toBeVisible();
    await expect(dlRow.getByRole('button', { name: /Pause|Resume|Cancel/ })).toHaveCount(0);

    const main = page.locator('main');

    // Pause running job -> transitions to paused and swaps Pause -> Resume
    await runningRow.getByRole('button', { name: /Pause/ }).click();
    await expect(main.getByRole('status')).toContainText('Paused Sync job.');
    await expect(runningRow).toHaveAttribute('data-job-status', 'paused');
    await expect(runningRow.getByRole('button', { name: /Resume/ })).toBeVisible();
    await expect(runningRow.getByRole('button', { name: /Pause/ })).toHaveCount(0);

    // Resume paused job -> transitions to running and swaps Resume -> Pause
    await pausedRow.getByRole('button', { name: /Resume/ }).click();
    await expect(main.getByRole('status')).toContainText('Resumed Batch Delete job.');
    await expect(pausedRow).toHaveAttribute('data-job-status', 'running');
    await expect(pausedRow.getByRole('button', { name: /Pause/ })).toBeVisible();
    await expect(pausedRow.getByRole('button', { name: /Resume/ })).toHaveCount(0);

    // Cancel requires confirmation: dismissing dialog leaves job pending
    await pendingRow.getByRole('button', { name: /Cancel/ }).click();
    const confirmDialog = page.getByRole('dialog');
    await expect(confirmDialog).toContainText('Cancel Analysis job?');
    await confirmDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(pendingRow).toHaveAttribute('data-job-status', 'pending');

    // Confirming cancel transitions job to cancelled and removes controls
    await pendingRow.getByRole('button', { name: /Cancel/ }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Cancel job', exact: true }).click();
    await expect(main.getByRole('status')).toContainText('Cancelled Analysis job.');
    await expect(pendingRow).toHaveAttribute('data-job-status', 'cancelled');
    await expect(pendingRow.getByRole('button')).toHaveCount(0);

    // Dismissing dead-letter failure removes Retry and Dismiss controls
    await dlRow.getByRole('button', { name: /Dismiss/ }).click();
    await expect(main.getByRole('status')).toContainText('Dismissed AI Processing failure.');
    await expect(dlRow.getByRole('button')).toHaveCount(0);
  });

  test('executes retry on a dead-letter job and surfaces safe error feedback on control failure', async ({
    page,
    clearDB,
  }) => {
    clearDB();
    const db = new Database(DB_PATH);
    const retryKey = '8'.repeat(32);
    const conflictKey = '9'.repeat(32);
    db.transaction(() => {
      db.prepare(
        `INSERT INTO job (
           id, type, status, progress, attempt, error_message, terminal_reason, created_at, public_history_key
         ) VALUES (?, ?, 'failed', 0.1, 3, 'Paperless network timeout', 'automated_retry_exhausted', ?, ?)`,
      ).run('dl-retry-ok', 'analysis', '2026-07-24T12:02:00.000Z', retryKey);
      db.prepare(
        `INSERT INTO dispatch_intent (
           id, task, operation, job_id, trigger_kind, status, attempt_count, terminal_reason, created_at, updated_at
         ) VALUES ('intent-retry-ok', 'analysis', 'analysis', 'dl-retry-ok', 'manual', 'dead_letter', 3, 'automated_retry_exhausted', '2026-07-24T12:02:00.000Z', '2026-07-24T12:02:00.000Z')`,
      ).run();

      db.prepare(
        `INSERT INTO job (
           id, type, status, progress, attempt, error_message, terminal_reason, created_at, public_history_key
         ) VALUES (?, ?, 'failed', 0.1, 3, 'Paperless network timeout', 'automated_retry_exhausted', ?, ?)`,
      ).run('dl-retry-conflict', 'sync', '2026-07-24T12:01:00.000Z', conflictKey);
      db.prepare(
        `INSERT INTO dispatch_intent (
           id, task, operation, job_id, trigger_kind, status, attempt_count, terminal_reason, created_at, updated_at
         ) VALUES ('intent-retry-conflict', 'sync', 'sync', 'dl-retry-conflict', 'manual', 'dead_letter', 3, 'automated_retry_exhausted', '2026-07-24T12:01:00.000Z', '2026-07-24T12:01:00.000Z')`,
      ).run();
      // Hold an active sync lease so retrying sync produces a real 409 CONFLICT from the server.
      db.prepare(
        `INSERT INTO operation_lease (id, operation, owner_id, acquired_at)
         VALUES ('lease-sync-conflict', 'sync', 'other-active-sync', '2026-07-24T12:03:00.000Z')`,
      ).run();
    })();
    db.close();

    await page.goto('/jobs?pageSize=10');

    const main = page.locator('main');

    // Real 409 conflict surfaces safe alert feedback without reporting success
    const conflictRow = page.locator(`[data-job-key="${conflictKey}"]`);
    await conflictRow.getByRole('button', { name: /Retry/ }).click();
    await expect(main.getByRole('alert')).toContainText(
      'The request conflicts with the current state',
    );
    await expect(conflictRow).toHaveAttribute('data-job-status', 'failed');

    // Clear the conflicting lease so retry succeeds cleanly on the real server endpoint
    const dbCleanup = new Database(DB_PATH);
    dbCleanup.prepare(`DELETE FROM operation_lease WHERE id = 'lease-sync-conflict'`).run();
    dbCleanup.close();

    const retryRow = page.locator(`[data-job-key="${retryKey}"]`);
    await retryRow.getByRole('button', { name: /Retry/ }).click();
    await expect(main.getByRole('status')).toContainText('Requeued Analysis job for retry.');
    await expect(retryRow).not.toHaveAttribute('data-job-status', 'failed');
  });
});
