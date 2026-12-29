import AxeBuilder from '@axe-core/playwright';
import { type Locator, type Page } from '@playwright/test';
import Database from 'better-sqlite3';
import { DB_PATH, expect, test } from './fixtures/test-app';

function seedAiPendingResult(documentId: string): void {
  const db = new Database(DB_PATH);
  try {
    db.prepare(
      `
      INSERT INTO ai_processing_result (
        id, document_id, paperless_id, provider, model, suggested_title,
        suggested_correspondent, suggested_tags_json, confidence_json,
        current_title, applied_status, created_at
      ) VALUES (?, ?, 1, 'openai', 'e2e-model', 'Suggested Invoice',
        'New Corp', '["new-tag"]', '{"title":0.95,"correspondent":0.9,"tags":0.88}',
        'Test Document 1', 'pending_review', '2026-01-01T00:00:00.000Z')
    `,
    ).run('a11y-modal-pending', documentId);
  } finally {
    db.close();
  }
}

async function assertFocusStaysTrapped(page: Page, dialog: Locator, tabCount = 6): Promise<void> {
  for (let i = 0; i < tabCount; i++) {
    await page.keyboard.press('Tab');
    expect(await dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  }
  for (let i = 0; i < tabCount; i++) {
    await page.keyboard.press('Shift+Tab');
    expect(await dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  }
}

test.describe('Modal dialogs and mobile AI detail drawer focus management', () => {
  test.beforeEach(async ({ request }) => {
    await request.post('http://localhost:18923/__control__/reset');
  });

  test.afterEach(async ({ clearDB, request }) => {
    clearDB();
    await request.post('http://localhost:18923/__control__/reset');
  });

  for (const view of ['group', 'bulk'] as const) {
    test(`${view} delete confirmation restores fallback focus while the trigger is disabled`, async ({
      page,
      seedDB,
    }) => {
      const { groupIds } = seedDB();
      const submit = Promise.withResolvers<void>();
      const finishJob = Promise.withResolvers<void>();
      await page.route('**/api/v1/batch/delete-non-primary', async (route) => {
        await submit.promise;
        await route.fulfill({ status: 202, json: { data: { jobId: 'focus-delete' } } });
      });
      await page.route('**/api/v1/jobs/focus-delete/progress', async (route) => {
        await finishJob.promise;
        await route.fulfill({
          contentType: 'text/event-stream',
          body: 'event: complete\ndata: {"status":"completed","deletedDocuments":1}\n\n',
        });
      });
      try {
        await page.goto(view === 'group' ? `/duplicates/${groupIds[0]}` : '/duplicates');
        const trigger = page.getByRole('button', {
          name: view === 'group' ? 'Delete Duplicates' : 'Delete Non-Primary',
          exact: true,
        });
        if (view === 'bulk') {
          await page.locator('tbody tr').first().getByRole('checkbox').check();
        }
        await trigger.press('Enter');
        const preview = page.getByRole('dialog', { name: 'Review documents to delete' });
        if (view === 'bulk') {
          await preview.getByLabel('I reviewed this exact deletion list').check();
          await preview.getByRole('button', { name: 'Delete 1 document' }).click();
        }
        const confirmation = page.getByRole('dialog', {
          name:
            view === 'group'
              ? 'Delete Non-Primary Documents'
              : 'Confirm deletion of reviewed documents',
          exact: true,
        });
        await expect(confirmation.getByRole('button', { name: 'Cancel' })).toBeFocused();
        await confirmation
          .getByRole('button', {
            name: view === 'group' ? 'Delete Documents' : 'Move documents to recycle bin',
          })
          .click();
        if (view === 'bulk') {
          await expect(confirmation).toBeHidden();
          await expect(preview).toBeFocused();
        }
        submit.resolve();
        await expect(confirmation).toBeHidden();
        await expect(trigger).toBeDisabled();
        if (view === 'bulk') {
          await expect(preview).toBeHidden();
          await expect(page.getByRole('heading', { name: 'Duplicate Groups' })).toBeFocused();
        } else {
          await expect(page.getByText('Starting...', { exact: true })).toBeVisible();
          await expect
            .poll(() => page.evaluate(() => document.activeElement?.tagName), {
              message: 'Confirmation must not leave focus on BODY',
            })
            .not.toBe('BODY');
        }
      } finally {
        submit.resolve();
        finishJob.resolve();
      }
    });
  }

  test('purge confirmation restores fallback focus while the trigger is disabled', async ({
    page,
    seedDB,
  }) => {
    seedDB();
    const submit = Promise.withResolvers<void>();
    await page.route('**/api/v1/batch/purge-deleted', async (route) => {
      await submit.promise;
      await route.fulfill({ json: { data: { purged: 1 } } });
    });
    try {
      await page.goto('/duplicates');
      const trigger = page.getByRole('button', { name: 'Purge All 1 Deleted' });
      await trigger.press('Enter');
      const dialog = page.getByRole('dialog', { name: 'Purge All 1 Deleted Group' });
      await dialog.getByRole('button', { name: 'Purge All', exact: true }).click();
      await expect(dialog).toBeHidden();
      await expect(trigger).toBeDisabled();
      await expect(page.getByRole('heading', { name: 'Duplicate Groups' })).toBeFocused();
    } finally {
      submit.resolve();
    }
  });

  test('duplicates list recycle-bin prompt is modal, traps focus, keeps parent open on nested Escape, and restores fallback focus', async ({
    page,
    seedDB,
  }) => {
    seedDB();
    await page.goto('/duplicates');

    await page.locator('tbody tr').first().locator('input[type="checkbox"]').check();
    await page.getByRole('button', { name: 'Delete Non-Primary', exact: true }).click();
    const preview = page.getByRole('dialog', { name: 'Review documents to delete', exact: true });
    await preview.getByLabel('I reviewed this exact deletion list').check();
    await preview.getByRole('button', { name: 'Delete 1 document', exact: true }).click();
    await page
      .getByRole('dialog', { name: 'Confirm deletion of reviewed documents', exact: true })
      .getByRole('button', { name: 'Move documents to recycle bin', exact: true })
      .click();

    const recycleDialog = page.getByRole('dialog', { name: 'Delete complete', exact: true });
    await expect(recycleDialog).toBeVisible({ timeout: 15_000 });
    expect(await recycleDialog.evaluate((el) => (el as HTMLDialogElement).matches(':modal'))).toBe(
      true,
    );

    const emptyButton = recycleDialog.getByRole('button', {
      name: 'Empty Recycle Bin',
      exact: true,
    });
    await expect(emptyButton).toBeVisible();

    const axeResults = await new AxeBuilder({ page }).include('dialog[open]').analyze();
    expect(axeResults.violations).toEqual([]);

    await assertFocusStaysTrapped(page, recycleDialog);

    // Open nested confirmation and press Escape: closes ONLY the nested confirmation.
    await emptyButton.click();
    const emptyConfirm = page.getByRole('dialog', { name: 'Empty Recycle Bin', exact: true });
    await expect(emptyConfirm).toBeVisible();
    expect(await emptyConfirm.evaluate((el) => (el as HTMLDialogElement).matches(':modal'))).toBe(
      true,
    );
    await assertFocusStaysTrapped(page, emptyConfirm, 4);

    await page.keyboard.press('Escape');
    await expect(emptyConfirm).toBeHidden();
    await expect(recycleDialog).toBeVisible();
    expect(await recycleDialog.evaluate((el) => (el as HTMLDialogElement).matches(':modal'))).toBe(
      true,
    );
    await expect(emptyButton).toBeFocused();

    // Pressing Escape on the parent closes it and restores fallback focus to the main heading.
    await page.keyboard.press('Escape');
    await expect(recycleDialog).toBeHidden();
    await expect(
      page.getByRole('heading', { name: 'Duplicate Groups', exact: true }),
    ).toBeFocused();
  });

  test('duplicate detail recycle-bin prompt is modal, traps focus, keeps parent open on nested Escape, and restores trigger focus on close', async ({
    page,
    seedDB,
  }) => {
    const seed = seedDB();
    await page.goto(`/duplicates/${seed.groupIds[0]}`);

    const deleteButton = page.getByRole('button', { name: 'Delete Duplicates', exact: true });
    await deleteButton.evaluate((el) => {
      (window as unknown as { __restoredToDeleteTrigger?: boolean }).__restoredToDeleteTrigger =
        false;
      el.addEventListener('focus', () => {
        (window as unknown as { __restoredToDeleteTrigger?: boolean }).__restoredToDeleteTrigger =
          true;
      });
    });

    await deleteButton.click();
    await page
      .getByRole('dialog', { name: 'Delete Non-Primary Documents', exact: true })
      .getByRole('button', { name: 'Delete Documents', exact: true })
      .click();

    const recycleDialog = page.getByRole('dialog', { name: 'Delete Complete', exact: true });
    await expect(recycleDialog).toBeVisible({ timeout: 15_000 });
    expect(await recycleDialog.evaluate((el) => (el as HTMLDialogElement).matches(':modal'))).toBe(
      true,
    );

    const emptyButton = recycleDialog.getByRole('button', {
      name: 'Empty Recycle Bin',
      exact: true,
    });
    await expect(emptyButton).toBeVisible();

    const axeResults = await new AxeBuilder({ page }).include('dialog[open]').analyze();
    expect(axeResults.violations).toEqual([]);

    await assertFocusStaysTrapped(page, recycleDialog);

    // Open nested confirmation and press Escape: closes ONLY the nested confirmation.
    await emptyButton.click();
    const emptyConfirm = page.getByRole('dialog', { name: 'Empty Recycle Bin', exact: true });
    await expect(emptyConfirm).toBeVisible();
    expect(await emptyConfirm.evaluate((el) => (el as HTMLDialogElement).matches(':modal'))).toBe(
      true,
    );

    await page.keyboard.press('Escape');
    await expect(emptyConfirm).toBeHidden();
    await expect(recycleDialog).toBeVisible();
    expect(await recycleDialog.evaluate((el) => (el as HTMLDialogElement).matches(':modal'))).toBe(
      true,
    );
    await expect(emptyButton).toBeFocused();

    // Pressing Escape on the parent closes it, restores focus to the trigger, and navigates back.
    await deleteButton.evaluate(() => {
      (window as unknown as { __restoredToDeleteTrigger?: boolean }).__restoredToDeleteTrigger =
        false;
    });
    await page.keyboard.press('Escape');
    await expect(recycleDialog).toBeHidden();
    await expect(page).toHaveURL(/\/duplicates$/);
    expect(
      await page.evaluate(
        () =>
          (window as unknown as { __restoredToDeleteTrigger?: boolean }).__restoredToDeleteTrigger,
      ),
    ).toBe(true);
  });

  test('mobile AI detail drawer is a named modal dialog that traps focus, closes on Escape, and restores focus while desktop stays non-modal', async ({
    page,
    seedDB,
  }) => {
    const { documentIds } = seedDB();
    seedAiPendingResult(documentIds[0]);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/ai-processing/review?queue=review&limit=20');

    const triggerCard = page
      .getByRole('main')
      .getByRole('button', { name: 'Test Document 1', exact: true });
    await triggerCard.focus();
    await expect(triggerCard).toBeFocused();
    await page.keyboard.press('Enter');

    const drawerDialog = page.getByRole('dialog', { name: 'AI result details', exact: true });
    await expect(drawerDialog).toBeVisible();
    await expect(
      drawerDialog.getByRole('heading', { name: 'Test Document 1', exact: true }),
    ).toBeVisible();
    expect(await drawerDialog.evaluate((el) => (el as HTMLDialogElement).matches(':modal'))).toBe(
      true,
    );
    expect(await drawerDialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);

    const axeResults = await new AxeBuilder({ page }).include('dialog[open]').analyze();
    expect(axeResults.violations).toEqual([]);

    await assertFocusStaysTrapped(page, drawerDialog, 10);

    await page.keyboard.press('Escape');
    await expect(drawerDialog).toBeHidden();
    await expect(triggerCard).toBeFocused();

    // Re-open and close via Close button: still restores focus to trigger card.
    await page.keyboard.press('Enter');
    await expect(drawerDialog).toBeVisible();
    await drawerDialog.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(drawerDialog).toBeHidden();
    await expect(triggerCard).toBeFocused();

    // Desktop layout keeps the non-modal <aside>.
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByRole('row').filter({ hasText: 'Test Document 1' }).click();
    await expect(
      page.getByRole('complementary', { name: 'AI result details', exact: true }),
    ).toBeVisible();
    await expect(page.locator('dialog[open]')).toHaveCount(0);
  });
});
