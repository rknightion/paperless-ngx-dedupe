import AxeBuilder from '@axe-core/playwright';
import { type Locator } from '@playwright/test';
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
    ).run('a11y-control-pending', documentId);
  } finally {
    db.close();
  }
}

function seedSixMemberDuplicateGroup(documentIds: string[]): string {
  const db = new Database(DB_PATH);
  const groupId = 'group-many-members';
  try {
    db.prepare(
      `
      INSERT INTO duplicate_group (
        id, confidence_score, jaccard_similarity, fuzzy_text_ratio,
        algorithm_version, status, created_at, updated_at
      ) VALUES (?, 0.96, 0.92, 0.9, 'v1', 'pending', '2026-01-05T00:00:00Z', '2026-01-05T00:00:00Z')
    `,
    ).run(groupId);

    const insertMember = db.prepare(`
      INSERT INTO duplicate_member (id, group_id, document_id, is_primary)
      VALUES (?, ?, ?, ?)
    `);
    for (let i = 0; i < 6; i++) {
      insertMember.run(`many-member-${i}`, groupId, documentIds[i], i === 0 ? 1 : 0);
    }
  } finally {
    db.close();
  }
  return groupId;
}

function contrastRatio(first: string, second: string): number {
  function luminance(colour: string): number {
    const channels = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(colour);
    if (!channels) throw new Error(`Expected an opaque sRGB colour, got ${colour}`);
    const [r, g, b] = channels.slice(1).map((channel) => {
      const value = Number(channel) / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }

  const a = luminance(first);
  const b = luminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

test.describe('AI and duplicate control names, labels, and disclosure states', () => {
  test.afterEach(({ clearDB }) => {
    clearDB();
  });

  for (const scheme of ['light', 'dark'] as const) {
    test(`inverse bulk action focus contrast in ${scheme}`, async ({ page, seedDB }) => {
      const { documentIds } = seedDB();
      seedAiPendingResult(documentIds[0]);
      await page.emulateMedia({ colorScheme: scheme });

      for (const [path, selection, action] of [
        ['/duplicates', 'Select all groups on this page', 'Clear selection'],
        ['/ai-processing/review?queue=review', 'Select Test Document 1', 'Reject selected'],
      ]) {
        await page.goto(path);
        await expect(page.locator('html')).toHaveCSS('color-scheme', scheme);
        await page.getByRole('checkbox', { name: selection, exact: true }).check();

        const button = page.getByRole('button', { name: action, exact: true });
        await page.keyboard.press('Tab');
        await button.focus();
        await expect(button).toBeFocused();
        const { outline, surface } = await button.evaluate(async (element) => {
          const style = getComputedStyle(element);
          // Force a style read before waiting for the focus transition.
          if (style.outlineStyle !== 'solid' || parseFloat(style.outlineWidth) === 0) {
            throw new Error('Keyboard focus did not produce an outline');
          }
          await Promise.allSettled(element.getAnimations().map((animation) => animation.finished));
          let parent = element.parentElement;
          while (parent) {
            const background = getComputedStyle(parent).backgroundColor;
            if (background !== 'rgba(0, 0, 0, 0)') {
              return { outline: style.outlineColor, surface: background };
            }
            parent = parent.parentElement;
          }
          throw new Error('Bulk action surface not found');
        });
        expect(
          contrastRatio(outline, surface),
          `${action} keyboard focus contrast`,
        ).toBeGreaterThanOrEqual(3);
      }
    });
  }

  for (const scheme of ['light', 'dark'] as const) {
    test(`flush controls keep their keyboard outlines inside in ${scheme}`, async ({
      page,
      seedDB,
    }) => {
      seedDB();
      await page.emulateMedia({ colorScheme: scheme });

      async function expectInset(control: Locator): Promise<void> {
        await expect(control).toBeFocused();
        const { style, width, offset } = await control.evaluate((element) => {
          const computed = getComputedStyle(element);
          return {
            style: computed.outlineStyle,
            width: parseFloat(computed.outlineWidth),
            offset: parseFloat(computed.outlineOffset),
          };
        });
        expect(style).toBe('solid');
        expect(width).toBeGreaterThan(0);
        expect(offset + width, `${control} must keep the full outline inside`).toBeLessThanOrEqual(
          0,
        );
      }

      const main = page.getByRole('main');
      await page.goto('/');
      await expect(page.locator('html')).toHaveCSS('color-scheme', scheme);
      for (const name of [
        /^Total Documents/,
        /^Pending Groups/,
        /^Pending Analysis/,
        /^Pending review/,
        /^Failed/,
      ]) {
        await page.keyboard.press('Tab');
        const link = main.getByRole('link', { name });
        await link.focus();
        await expectInset(link);
      }

      await page.goto('/ai-processing/review');
      const trigger = main.getByRole('button', { name: 'Choose AI processing scope' });
      await expect(async () => {
        await trigger.press('Enter');
        await expect(trigger).toHaveAttribute('aria-expanded', 'true', { timeout: 500 });
      }).toPass({ timeout: 10_000 });
      const menu = main.locator('#ai-processing-scope-menu');
      for (const button of await menu.getByRole('button').all()) {
        await page.keyboard.press('Tab');
        await expectInset(button);
      }
      await page.keyboard.press('Escape');
      const queues = main.getByRole('navigation', { name: 'AI review queues' });
      for (const name of ['Review suggestions', 'Extraction failures', 'Apply audit']) {
        const link = queues.getByRole('link', { name, exact: true });
        await link.focus();
        await expectInset(link);
      }

      await page.goto('/ai-processing/history');
      await page.keyboard.press('Tab');
      for (const name of ['All', 'Applied', 'Partial']) {
        const button = main.getByRole('button', { name, exact: true });
        await button.focus();
        await expectInset(button);
      }
    });
  }

  for (const scheme of ['light', 'dark'] as const) {
    test(`native filter fields have contrasting borders in ${scheme}`, async ({ page, seedDB }) => {
      seedDB();
      await page.emulateMedia({ colorScheme: scheme });

      for (const [path, labels] of [
        [
          '/duplicates?queue=pending',
          ['Review queue', 'Correspondent', 'Min confidence', 'Max confidence', 'Groups per page'],
        ],
        ['/duplicates?status=all', ['Status', 'Sort by']],
        [
          '/ai-processing/queue',
          ['Search documents', 'Sort documents', 'Correspondent', 'Document type', 'Filter by tag'],
        ],
      ] as const) {
        await page.goto(path);
        await expect(page.locator('html')).toHaveCSS('color-scheme', scheme);
        for (const label of labels) {
          const field = page.getByLabel(label, { exact: true });
          await expect(field).toBeVisible();
          const { border, fill, surface } = await field.evaluate((element) => {
            const style = getComputedStyle(element);
            if (parseFloat(style.borderTopWidth) === 0) throw new Error('Field has no border');
            let parent = element.parentElement;
            while (parent) {
              const background = getComputedStyle(parent).backgroundColor;
              if (background !== 'rgba(0, 0, 0, 0)') {
                return {
                  border: style.borderTopColor,
                  fill: style.backgroundColor,
                  surface: background,
                };
              }
              parent = parent.parentElement;
            }
            throw new Error('Form surface not found');
          });
          expect(
            contrastRatio(border, fill),
            `${label} border against field fill`,
          ).toBeGreaterThanOrEqual(3);
          expect(
            contrastRatio(border, surface),
            `${label} border against surrounding surface`,
          ).toBeGreaterThanOrEqual(3);
        }
      }
    });
  }

  test('AI queue filter bar, select-all toggle, and cost comparison dialog have accessible names and labels', async ({
    page,
    seedDB,
  }) => {
    seedDB();

    await page.route('**/api/v1/ai/costs/estimate-detailed', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          data: {
            documentCount: 10,
            tokenBreakdown: {
              systemPromptTokens: 400,
              totalUserPromptTokens: 1200,
            },
            currentModel: {
              provider: 'openai',
              modelId: 'gpt-5-mini',
              modelName: 'GPT-5 mini',
              hasCachePricing: true,
              bestCase: { totalCostUsd: 0.012, perDocumentCostUsd: 0.0012 },
              worstCase: { totalCostUsd: 0.02, perDocumentCostUsd: 0.002 },
            },
            allModels: [
              {
                provider: 'openai',
                modelId: 'gpt-5-mini',
                modelName: 'GPT-5 mini',
                hasCachePricing: true,
                bestCase: { totalCostUsd: 0.012, perDocumentCostUsd: 0.0012 },
                worstCase: { totalCostUsd: 0.02, perDocumentCostUsd: 0.002 },
              },
            ],
          },
        }),
      });
    });

    await page.goto('/ai-processing/queue');

    // Persistent <label for> elements on search, tag, and select controls
    const searchInput = page.getByLabel('Search documents', { exact: true });
    await expect(searchInput).toBeVisible();
    await page.getByText('Search documents', { exact: true }).click();
    await expect(searchInput).toBeFocused();

    const tagInput = page.getByLabel('Filter by tag', { exact: true });
    await expect(tagInput).toBeVisible();
    await page.getByText('Filter by tag', { exact: true }).click();
    await expect(tagInput).toBeFocused();

    await expect(page.getByLabel('Sort documents', { exact: true })).toBeVisible();
    await expect(page.getByLabel('Correspondent', { exact: true })).toBeVisible();
    await expect(page.getByLabel('Document type', { exact: true })).toBeVisible();

    // Queue table select-all toggle exposes name and pressed state
    const selectAllButton = page.getByRole('button', { name: 'Select all', exact: true });
    await expect(selectAllButton).toHaveAttribute('aria-pressed', 'false');
    await selectAllButton.click();
    const deselectAllButton = page.getByRole('button', { name: 'Deselect all', exact: true });
    await expect(deselectAllButton).toHaveAttribute('aria-pressed', 'true');
    await deselectAllButton.click();
    await expect(selectAllButton).toHaveAttribute('aria-pressed', 'false');

    // Cost comparison dialog icon-only close button exposes Close and passes axe
    await page.getByRole('button', { name: 'Compare models' }).click();
    const costDialog = page.getByRole('dialog', { name: 'Cost comparison' });
    await expect(costDialog).toBeVisible();
    const closeButtons = costDialog.getByRole('button', { name: 'Close', exact: true });
    await expect(closeButtons).toHaveCount(2);

    const axeResults = await new AxeBuilder({ page }).include('dialog[open]').analyze();
    expect(axeResults.violations).toEqual([]);

    await closeButtons.first().click();
    await expect(costDialog).toBeHidden();
  });

  test('AI scope disclosure menu exposes expanded state and closes on Escape and focus-out', async ({
    page,
    seedDB,
  }) => {
    const { documentIds } = seedDB();
    seedAiPendingResult(documentIds[0]);

    await page.goto('/ai-processing/review');

    const trigger = page.getByRole('button', { name: 'Choose AI processing scope', exact: true });
    const menu = page.locator('#ai-processing-scope-menu');

    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await expect(trigger).toHaveAttribute('aria-controls', 'ai-processing-scope-menu');
    await expect(menu).toBeHidden();

    // Open and close via Escape (focus returns to trigger)
    await trigger.click();
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await expect(menu).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await expect(menu).toBeHidden();
    await expect(trigger).toBeFocused();

    // Open and close via focus-out (Shift+Tab back to Process new button)
    await trigger.click();
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await expect(menu).toBeVisible();

    await page.keyboard.press('Shift+Tab');
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await expect(menu).toBeHidden();

    // Open and close via outside click
    await trigger.click();
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await page.getByRole('heading', { name: 'AI processing', exact: true }).click();
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await expect(menu).toBeHidden();
  });

  test('AI preflight dialog has a title while loading and disclosure state on new entities toggle', async ({
    page,
    seedDB,
  }) => {
    const { documentIds } = seedDB();
    seedAiPendingResult(documentIds[0]);

    let releasePreflight!: () => void;
    const preflightGate = new Promise<void>((resolve) => {
      releasePreflight = resolve;
    });

    await page.route('**/api/v1/ai/results/preflight', async (route) => {
      await preflightGate;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          data: {
            token: 'synthetic-preflight-token',
            preflight: {
              totalDocuments: 1,
              fieldsChanged: {
                title: 1,
                correspondent: 1,
                documentType: 0,
                tags: 1,
                created: 0,
                customFields: 0,
              },
              confidenceDistribution: { high: 1, medium: 0, low: 0 },
              newEntitiesCreated: {
                correspondents: ['New Corp'],
                documentTypes: [],
                tags: ['new-tag'],
              },
              skippedEntities: { correspondents: [], documentTypes: [], tags: [] },
              lowConfidenceCount: 0,
              destructiveClearCount: 0,
              tagsRemoved: 0,
              documentsLosingTags: 0,
              noOpCount: 0,
            },
          },
        }),
      });
    });

    await page.goto('/ai-processing/review?queue=review');
    await page.getByRole('checkbox', { name: 'Select Test Document 1', exact: true }).check();
    await page
      .getByRole('group', { name: 'Fields for selected documents' })
      .getByText('Title', { exact: true })
      .click();
    await page.getByRole('button', { name: 'Review selected fields' }).click();

    // Loading state dialog has accessible title resolved via aria-labelledby="preflight-title"
    const loadingDialog = page.getByRole('dialog', { name: 'Computing preflight summary' });
    await expect(loadingDialog).toBeVisible();
    await expect(loadingDialog.locator('#preflight-title')).toHaveText(
      'Computing preflight summary',
    );
    const loadingAxe = await new AxeBuilder({ page }).include('dialog[open]').analyze();
    expect(loadingAxe.violations).toEqual([]);

    // Release response and inspect loaded disclosure toggle
    releasePreflight();
    const loadedDialog = page.getByRole('dialog', { name: 'Apply to 1 document' });
    await expect(loadedDialog).toBeVisible();

    const entitiesToggle = loadedDialog.getByRole('button', { name: 'Show', exact: true });
    const entitiesList = loadedDialog.locator('#preflight-new-entities');
    await expect(entitiesToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(entitiesToggle).toHaveAttribute('aria-controls', 'preflight-new-entities');
    await expect(entitiesList).toBeHidden();

    await entitiesToggle.click();
    const hideToggle = loadedDialog.getByRole('button', { name: 'Hide', exact: true });
    await expect(hideToggle).toHaveAttribute('aria-expanded', 'true');
    await expect(entitiesList).toBeVisible();
    await expect(entitiesList).toContainText('New Corp');
    await expect(entitiesList).toContainText('new-tag');

    await hideToggle.click();
    await expect(entitiesToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(entitiesList).toBeHidden();
  });

  test('AI route accessibility: names each view on arrival and navigation', async ({
    page,
    seedDB,
  }) => {
    seedDB();
    await page.goto('/ai-processing/queue');
    await expect(page).toHaveTitle('AI Queue - Paperless NGX Dedupe');

    const views = page.getByRole('navigation', { name: 'AI processing sections' });
    for (const [link, title] of [
      [/^Review\b/, 'AI Review'],
      [/^History\b/, 'AI History'],
      [/^Custom fields$/, 'AI Custom Fields'],
      [/^Queue\b/, 'AI Queue'],
    ] as const) {
      await views.getByRole('link', { name: link }).click();
      await expect(page).toHaveTitle(`${title} - Paperless NGX Dedupe`);
    }
  });

  test('Duplicate group preview modal exposes close name, pressed member selection, and labeled member select', async ({
    page,
    seedDB,
  }) => {
    const { documentIds } = seedDB();
    seedSixMemberDuplicateGroup(documentIds);

    // Open preview for the 3-member ignored group (<= 4 secondary buttons)
    await page.goto('/duplicates?queue=ignored');
    const threeMemberRow = page.getByRole('row').filter({ hasText: 'Test Document 3' });
    const previewThree = threeMemberRow.getByRole('button', {
      name: 'Preview 3 members in Test Document 3',
      exact: true,
    });
    await expect(previewThree).toHaveAttribute('type', 'button');
    await previewThree.click();

    const modal = page.getByRole('dialog');
    await expect(modal).toBeVisible();
    const closeButton = modal.getByRole('button', { name: 'Close', exact: true });
    await expect(closeButton).toBeVisible();

    const memberGroup = modal.getByRole('group', { name: 'Comparison document' });
    const memberButtons = memberGroup.getByRole('button');
    await expect(memberButtons).toHaveCount(2);
    await expect(memberButtons.nth(0)).toHaveAttribute('aria-pressed', 'true');
    await expect(memberButtons.nth(1)).toHaveAttribute('aria-pressed', 'false');

    await memberButtons.nth(1).click();
    await expect(memberButtons.nth(0)).toHaveAttribute('aria-pressed', 'false');
    await expect(memberButtons.nth(1)).toHaveAttribute('aria-pressed', 'true');

    const smallAxe = await new AxeBuilder({ page }).include('dialog[open]').analyze();
    expect(smallAxe.violations).toEqual([]);

    await closeButton.click();
    await expect(modal).toBeHidden();

    // Open preview for the 6-member pending group (> 4 secondary members -> labeled <select>)
    await page.goto('/duplicates?queue=pending');
    await page
      .getByRole('button', { name: 'Preview 6 members in Test Document 1', exact: true })
      .click();

    await expect(modal).toBeVisible();
    const memberSelect = modal.getByLabel('Comparison document', { exact: true });
    await expect(memberSelect).toBeVisible();
    await expect(memberSelect).toHaveValue('0');
    await memberSelect.selectOption('2');
    await expect(memberSelect).toHaveValue('2');

    const selectAxe = await new AxeBuilder({ page }).include('dialog[open]').analyze();
    expect(selectAxe.violations).toEqual([]);

    await modal.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(modal).toBeHidden();
  });
});
