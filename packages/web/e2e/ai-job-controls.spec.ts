import Database from 'better-sqlite3';
import { DB_PATH, expect, test } from './fixtures/test-app';

test('AI layout resumes and cancels the same paused job after reload', async ({
  page,
  request,
  clearDB,
}) => {
  const jobId = 'fixture-paused-ai-job';
  const jobPath = `/api/v1/jobs/${jobId}`;
  clearDB();
  const db = new Database(DB_PATH);
  try {
    db.prepare(
      `INSERT INTO job (id, type, status, progress, started_at, created_at)
       VALUES (?, 'ai_processing', 'paused', 0.4, ?, ?)`,
    ).run(jobId, '2099-01-01T00:00:00Z', '2099-01-01T00:00:00Z');
  } finally {
    db.close();
  }

  try {
    await page.goto('/ai-processing/queue');
    await page.reload();
    const panel = page.getByRole('region', { name: 'AI processing job' });
    const status = panel.getByRole('status');
    const resume = panel.getByRole('button', { name: 'Resume AI processing job' });
    const cancel = panel.getByRole('button', { name: 'Cancel AI processing job' });
    await expect(status).toHaveText('Processing paused');
    await expect(panel.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '40');
    await expect(page.getByRole('button', { name: 'Choose AI processing scope' })).toBeDisabled();

    await resume.click();
    await expect(status).toHaveText('Processing documents...');
    await expect(resume).toBeHidden();
    await expect(cancel).toBeEnabled();
    await expect(panel.getByRole('button', { name: /pause/i })).toHaveCount(0);
    const running = await request.get(jobPath);
    expect((await running.json()).data.status).toBe('running');

    expect((await request.post(`${jobPath}/pause`)).ok()).toBe(true);
    await expect(status).toHaveText('Processing paused');
    await cancel.click();
    await expect(panel).toBeHidden();
    await expect(page.getByText('Processing paused', { exact: true })).toHaveCount(0);
    const cancelled = await request.get(jobPath);
    expect((await cancelled.json()).data.status).toBe('cancelled');
  } finally {
    clearDB();
  }
});
