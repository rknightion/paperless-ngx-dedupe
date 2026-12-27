import AxeBuilder from '@axe-core/playwright';
import Database from 'better-sqlite3';
import { DB_PATH, expect, test } from './fixtures/test-app';
import type { SeedResult } from './fixtures/seed-data';

function seedAiPendingResults(documentIds: string[]): void {
  const db = new Database(DB_PATH);
  try {
    const insert = db.prepare(`
      INSERT INTO ai_processing_result (
        id, document_id, paperless_id, provider, model, suggested_title,
        suggested_correspondent, suggested_document_type, suggested_tags_json,
        confidence_json, current_title, applied_status, created_at
      ) VALUES (?, ?, ?, 'openai', 'e2e-model', ?, ?, ?, ?, ?, ?, 'pending_review', ?)
    `);
    insert.run(
      'ks-ai-one',
      documentIds[0],
      1,
      'Suggested Title 1',
      'Alice Corp',
      'Invoice',
      '["finance"]',
      '{"title":0.95,"correspondent":0.9,"documentType":0.85,"tags":0.8}',
      'Test Document 1',
      '2026-01-03T00:00:00.000Z',
    );
    insert.run(
      'ks-ai-two',
      documentIds[1],
      2,
      'Suggested Title 2',
      'Bob Ltd',
      'Receipt',
      '["receipts"]',
      '{"title":0.9,"correspondent":0.8,"documentType":0.8,"tags":0.8}',
      'Test Document 2',
      '2026-01-02T00:00:00.000Z',
    );
  } finally {
    db.close();
  }
}

test.describe('Keyboard shortcuts preference, Shift+? help, and AI guards', () => {
  let seed: SeedResult;

  test.beforeEach(async ({ seedDB, request }) => {
    seed = seedDB();
    seedAiPendingResults(seed.documentIds);
    const db = new Database(DB_PATH);
    db.prepare("UPDATE duplicate_group SET status = 'pending'").run();
    db.close();
    await request.post('http://localhost:18923/__control__/reset');
  });

  test.afterEach(({ clearDB }) => {
    clearDB();
  });

  test('Shift+? opens shortcut help in AI review and duplicate review by default (AC3)', async ({
    page,
  }) => {
    await page.goto('/ai-processing/review?queue=review');
    await expect(
      page.getByRole('button', { name: 'Keyboard shortcuts (?)', exact: true }),
    ).toBeVisible();

    await page.keyboard.press('Shift+?');
    const aiHelp = page.getByRole('dialog', { name: 'Keyboard shortcuts', exact: true });
    await expect(aiHelp).toBeVisible();
    await expect(
      aiHelp.getByRole('switch', { name: 'Single-key shortcuts', exact: true }),
    ).toHaveAttribute('aria-checked', 'true');
    for (const key of ['j', 'k', 'a', 'r', '1', '2', '3', '4', '/', '?', 'Esc']) {
      await expect(
        aiHelp.locator('kbd').filter({ hasText: new RegExp(`^${key.replace('?', '\\?')}$`) }),
      ).toBeVisible();
    }
    const axe = await new AxeBuilder({ page }).include('dialog[open]').analyze();
    expect(axe.violations).toEqual([]);
    await page.keyboard.press('Escape');
    await expect(aiHelp).toBeHidden();

    await page.goto(`/duplicates/${seed.groupIds[0]}`);
    await expect(page.getByText('Loading file metadata…')).toBeHidden();
    await expect(
      page.getByRole('button', { name: 'Keyboard shortcuts (?)', exact: true }),
    ).toBeVisible();
    await page.keyboard.press('Shift+?');
    const dupHelp = page.getByRole('dialog', { name: 'Keyboard shortcuts', exact: true });
    await expect(dupHelp).toBeVisible();
    await expect(
      dupHelp.getByRole('switch', { name: 'Single-key shortcuts', exact: true }),
    ).toHaveAttribute('aria-checked', 'true');
  });

  test('turning shortcuts off persists across reload and disables AI and duplicate shortcuts (AC1)', async ({
    page,
    request,
  }) => {
    const mutationRequests: string[] = [];
    page.on('request', (req) => {
      if (
        req.method() === 'POST' &&
        (req.url().includes('/preflight') || req.url().includes('/reject'))
      ) {
        mutationRequests.push(req.url());
      }
    });

    await page.goto('/settings');
    await page.getByRole('tab', { name: 'Accessibility', exact: true }).click();
    const settingsSwitch = page.getByRole('switch', { name: 'Single-key shortcuts', exact: true });
    await expect(settingsSwitch).toHaveAttribute('aria-checked', 'true');
    await settingsSwitch.click();
    await expect(settingsSwitch).toHaveAttribute('aria-checked', 'false');

    await page.reload();
    await page.getByRole('tab', { name: 'Accessibility', exact: true }).click();
    await expect(
      page.getByRole('switch', { name: 'Single-key shortcuts', exact: true }),
    ).toHaveAttribute('aria-checked', 'false');

    // AI review: all single-key shortcuts including ? are disabled
    await page.goto('/ai-processing/review?queue=review');
    await page.keyboard.press('Shift+?');
    await page.keyboard.press('?');
    await expect(
      page.getByRole('dialog', { name: 'Keyboard shortcuts', exact: true }),
    ).toBeHidden();
    await page.keyboard.press('/');
    await expect(page.getByRole('textbox', { name: 'Search documents' })).not.toBeFocused();
    await page.keyboard.press('j');
    await expect(page.getByRole('heading', { name: 'Test Document 1', exact: true })).toBeHidden();

    // Even with a row opened via click, field toggles, apply, reject, and navigation stay disabled
    await page.getByRole('row').filter({ hasText: 'Test Document 1' }).click();
    const titleCheckbox = page.getByRole('checkbox', { name: 'Apply title' });
    const correspondentCheckbox = page.getByRole('checkbox', { name: 'Apply correspondent' });
    await expect(titleCheckbox).toBeChecked();
    await expect(correspondentCheckbox).toBeChecked();
    await page.keyboard.press('1');
    await page.keyboard.press('4');
    await expect(titleCheckbox).toBeChecked();
    await expect(correspondentCheckbox).toBeChecked();
    await page.keyboard.press('a');
    await page.keyboard.press('r');
    await page.keyboard.press('j');
    await expect(page.getByRole('heading', { name: 'Test Document 1', exact: true })).toBeVisible();
    expect(mutationRequests).toEqual([]);

    // The help button remains clickable so users can re-enable shortcuts
    await page.getByRole('button', { name: 'Keyboard shortcuts (?)', exact: true }).click();
    const helpDialog = page.getByRole('dialog', { name: 'Keyboard shortcuts', exact: true });
    await expect(helpDialog).toBeVisible();
    const dialogSwitch = helpDialog.getByRole('switch', {
      name: 'Single-key shortcuts',
      exact: true,
    });
    await expect(dialogSwitch).toHaveAttribute('aria-checked', 'false');
    await page.keyboard.press('Escape');

    // Duplicate review: all single-key shortcuts including ? are disabled
    const dupUrl = `/duplicates/${seed.groupIds[0]}?returnParams=queue%3Dpending`;
    await page.goto(dupUrl);
    await expect(page.getByText('Loading file metadata…')).toBeHidden();
    await expect(
      page.getByRole('button', { name: 'Keyboard shortcuts (?)', exact: true }),
    ).toBeVisible();
    for (const key of ['Shift+?', '?', 'n', 'k', 'd', 's', '1', 'p']) {
      await page.keyboard.press(key);
    }
    await expect(page).toHaveURL(dupUrl);
    await expect(page.locator('dialog[open]')).toHaveCount(0);
    expect(
      (await (await request.get(`/api/v1/duplicates/${seed.groupIds[0]}`)).json()).data.status,
    ).toBe('pending');

    // Re-enabling from the help dialog restores shortcuts across reload
    await page.getByRole('button', { name: 'Keyboard shortcuts (?)', exact: true }).click();
    await dialogSwitch.click();
    await expect(dialogSwitch).toHaveAttribute('aria-checked', 'true');
    await page.keyboard.press('Escape');
    // The duplicate page requests file metadata from its client effect, not during SSR.
    const filesPath = `/api/v1/duplicates/${seed.groupIds[0]}/files`;
    await Promise.all([
      page.waitForRequest((request) => new URL(request.url()).pathname === filesPath),
      page.reload(),
    ]);
    await page.keyboard.press('Shift+?');
    await expect(helpDialog).toBeVisible();
    await page.keyboard.press('Escape');
    await page.keyboard.press('n');
    await expect(page).toHaveURL(`/duplicates/${seed.groupIds[1]}?returnParams=queue%3Dpending`);
  });

  test('AI review ignores modified keys, editable inputs, and open dialogs (AC2)', async ({
    page,
  }) => {
    const mutationRequests: string[] = [];
    page.on('request', (req) => {
      if (
        req.method() === 'POST' &&
        (req.url().includes('/preflight') || req.url().includes('/reject'))
      ) {
        mutationRequests.push(req.url());
      }
    });

    await page.goto('/ai-processing/review?queue=review');
    await page.getByRole('row').filter({ hasText: 'Test Document 1' }).click();
    await expect(page.getByRole('checkbox', { name: 'Apply title' })).toBeChecked();

    // Modified keys never apply, reject, toggle fields, or navigate
    for (const key of [
      'Control+a',
      'Meta+a',
      'Control+r',
      'Meta+r',
      'Alt+j',
      'Shift+A',
      'Control+4',
      'Meta+4',
      'Alt+4',
      'Shift+4',
    ]) {
      await page.keyboard.press(key);
    }
    await expect(page.getByRole('checkbox', { name: 'Apply title' })).toBeChecked();
    await expect(page.getByRole('heading', { name: 'Test Document 1', exact: true })).toBeVisible();
    expect(mutationRequests).toEqual([]);

    // Editable inputs absorb keystrokes without triggering shortcuts
    await page.keyboard.press('/');
    const searchInput = page.getByRole('textbox', { name: 'Search documents' });
    await expect(searchInput).toBeFocused();
    await page.keyboard.type('jkar1234?');
    await expect(searchInput).toHaveValue('jkar1234?');
    await expect(page.getByRole('checkbox', { name: 'Apply title' })).toBeChecked();
    await expect(
      page.getByRole('dialog', { name: 'Keyboard shortcuts', exact: true }),
    ).toBeHidden();
    expect(mutationRequests).toEqual([]);

    // Blur search input, then open modal help dialog and confirm AI shortcuts are suppressed
    await searchInput.evaluate((el) => (el as HTMLElement).blur());
    await page.keyboard.press('Shift+?');
    const helpDialog = page.getByRole('dialog', { name: 'Keyboard shortcuts', exact: true });
    await expect(helpDialog).toBeVisible();
    for (const key of ['j', 'k', 'a', 'r', '1', '4', '/']) {
      await page.keyboard.press(key);
    }
    expect(mutationRequests).toEqual([]);
    await expect(page.getByRole('checkbox', { name: 'Apply title' })).toBeChecked();
    await expect(page.getByRole('heading', { name: 'Test Document 1', exact: true })).toBeVisible();

    // Escape closes only the open modal dialog, leaving the AI detail drawer open
    await page.keyboard.press('Escape');
    await expect(helpDialog).toBeHidden();
    await expect(page.getByRole('heading', { name: 'Test Document 1', exact: true })).toBeVisible();

    // With dialog closed, key 4 toggles title selection and keys 1-3 keep their meanings
    const titleCheckbox = page.getByRole('checkbox', { name: 'Apply title' });
    const correspondentCheckbox = page.getByRole('checkbox', { name: 'Apply correspondent' });
    await expect(titleCheckbox).toBeChecked();
    await expect(correspondentCheckbox).toBeChecked();
    await page.keyboard.press('4');
    await expect(titleCheckbox).not.toBeChecked();
    await expect(correspondentCheckbox).toBeChecked();
    await page.keyboard.press('4');
    await expect(titleCheckbox).toBeChecked();
    await page.keyboard.press('1');
    await expect(correspondentCheckbox).not.toBeChecked();
    await expect(titleCheckbox).toBeChecked();

    // With dialog closed, plain 'j' navigates to the second result
    await page.keyboard.press('j');
    await expect(page.getByRole('heading', { name: 'Test Document 2', exact: true })).toBeVisible();
  });
});
