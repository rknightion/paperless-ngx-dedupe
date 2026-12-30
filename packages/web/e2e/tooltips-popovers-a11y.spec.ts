import AxeBuilder from '@axe-core/playwright';
import Database from 'better-sqlite3';
import { type Locator, type Page } from '@playwright/test';
import { DB_PATH, expect, test } from './fixtures/test-app';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

async function movePointerToCenter(page: Page, locator: Locator): Promise<void> {
  const box = await locator.boundingBox();
  expect(box).not.toBeNull();
  if (!box) return;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 10 });
}

async function assertHoverableAndDismissible(
  page: Page,
  trigger: Locator,
  tooltip: Locator,
): Promise<void> {
  // AC1: opens on focus, exposes aria-describedby, and dismisses with Escape without losing focus
  await trigger.focus();
  await expect(trigger).toBeFocused();
  await expect(tooltip).toBeVisible();

  const tooltipId = await tooltip.getAttribute('id');
  expect(tooltipId).toBeTruthy();
  await expect(trigger).toHaveAttribute('aria-describedby', tooltipId!);

  await page.keyboard.press('Escape');
  await expect(tooltip).toBeHidden();
  await expect(trigger).toBeFocused();
  await expect(trigger).not.toHaveAttribute('aria-describedby', /.+/);

  // Blur before testing pointer hoverability
  await trigger.evaluate((el) => (el as HTMLElement).blur());

  // AC2: pointer can move from trigger onto visible content without it closing
  await movePointerToCenter(page, trigger);
  await expect(tooltip).toBeVisible();

  await movePointerToCenter(page, tooltip);
  await page.waitForTimeout(200);
  await expect(tooltip).toBeVisible();

  // Moving pointer away closes the tooltip
  await page.mouse.move(0, 0);
  await expect(tooltip).toBeHidden();
}

test.describe('Tooltips, popovers, and thumbnail enlargement accessibility', () => {
  test.afterEach(({ clearDB }) => {
    clearDB();
  });

  test('Settings help info buttons sit outside labels, open on focus, dismiss on Escape, and stay open on hover', async ({
    page,
    seedDB,
  }) => {
    seedDB();
    await page.goto('/settings');
    await page.getByRole('tab', { name: 'Deduplication', exact: true }).click();

    const jaccardSlider = page.locator('#w-jaccard');
    const infoButton = page.getByRole('button', {
      name: 'More information about Jaccard weight',
      exact: true,
    });
    const tooltip = page.getByRole('tooltip');

    // Info button must be outside <label> so clicking it does not focus the slider
    await expect(page.locator('label[for="w-jaccard"] button')).toHaveCount(0);
    await infoButton.click();
    await expect(jaccardSlider).not.toBeFocused();
    await expect(infoButton).toBeFocused();
    await expect(tooltip).toContainText('MinHash fingerprints of word n-grams');

    const axeResults = await new AxeBuilder({ page }).include('main').analyze();
    expect(axeResults.violations).toEqual([]);

    await page.keyboard.press('Escape');
    await expect(tooltip).toBeHidden();
    await infoButton.evaluate((el) => (el as HTMLElement).blur());
    await page.mouse.move(0, 0);
    await page.waitForTimeout(150);

    await assertHoverableAndDismissible(page, infoButton, tooltip);
  });

  test('Confidence breakdown tooltips open on focus, dismiss on Escape, and stay open on hover', async ({
    page,
    seedDB,
  }) => {
    seedDB();
    await page.goto('/duplicates');

    const trigger = page.getByRole('button', { name: /HIGH 95\.0%/i }).first();
    const tooltip = page.getByRole('tooltip');

    await assertHoverableAndDismissible(page, trigger, tooltip);
    await trigger.focus();
    await expect(tooltip).toContainText('Score breakdown');
    await expect(tooltip).toContainText('Jaccard');
    await expect(tooltip).toContainText('Fuzzy Text');
  });

  for (const [minWords, expected] of [
    [20, 'Too few words (<20): 1'],
    [37, 'Too few words (<37): 1'],
    [undefined, 'Too few words: 1'],
  ] as const) {
    test(`Job skip-reason details open on focus, dismiss on Escape, and stay open on hover (minimum ${minWords ?? 'unknown'})`, async ({
      page,
      seedDB,
    }) => {
      seedDB();
      const db = new Database(DB_PATH);
      try {
        db.prepare(
          `INSERT INTO job (
          id, type, status, progress, started_at, completed_at, result_json, created_at, public_history_key
        ) VALUES (
          'job-skip-a11y', 'analysis', 'completed', 1.0,
          '2026-01-10T00:00:00Z', '2026-01-10T00:01:00Z',
          ?, '2026-01-10T00:01:00Z', 'abcdef0123456789abcdef0123456789'
        )`,
        ).run(
          JSON.stringify({
            minWords,
            documentsAnalyzed: 5,
            documentsSkipped: 3,
            totalDocuments: 8,
            groupsCreated: 1,
            skipReasons: { excludedByTag: 1, noContent: 1, tooShort: 1 },
          }),
        );
      } finally {
        db.close();
      }

      await page.goto('/');

      const trigger = page.getByRole('button', { name: '3 skipped', exact: true });
      const tooltip = page.getByRole('tooltip');

      await assertHoverableAndDismissible(page, trigger, tooltip);
      await trigger.focus();
      await expect(tooltip).toContainText('Skip reasons');
      await expect(tooltip).toContainText('Excluded by tag: 1');
      await expect(tooltip).toContainText('No text content: 1');
      await expect(tooltip).toContainText(expected);
    });
  }

  test('Wizard condensed thumbnails have a focusable trigger that enlarges on focus, dismisses on Escape, and stays open on hover', async ({
    page,
    seedDB,
  }) => {
    seedDB();

    await page.route('**/api/v1/paperless/documents/*/thumb*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'image/png',
        body: TINY_PNG,
      });
    });

    await page.goto('/duplicates/wizard');
    await page.locator('#threshold-range').fill('50');
    const nextButton = page.getByRole('button', { name: 'Next', exact: true });
    await expect(nextButton).toBeEnabled();
    await nextButton.click();

    await expect(page.getByRole('heading', { name: 'Review Matching Groups' })).toBeVisible();

    const trigger = page.getByRole('button', { name: /^Enlarge thumbnail:/ }).first();
    await expect(trigger).toBeVisible();
    await expect
      .poll(() =>
        trigger
          .locator('img')
          .evaluate(
            (img) =>
              (img as HTMLImageElement).complete && (img as HTMLImageElement).naturalWidth > 0,
          ),
      )
      .toBe(true);

    const tooltip = page.getByRole('tooltip');
    await assertHoverableAndDismissible(page, trigger, tooltip);

    await trigger.focus();
    await expect(tooltip.locator('img')).toBeVisible();
    await expect(tooltip.locator('img')).toHaveAttribute('alt', /\(enlarged\)$/);
  });
});
