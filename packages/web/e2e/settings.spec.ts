import { test, expect } from './fixtures/test-app';
import { readFile } from 'node:fs/promises';
import packageMetadata from '../../../package.json' with { type: 'json' };

test.describe('Settings Page', () => {
  test.beforeEach(async ({ seedDB }) => {
    seedDB();
  });

  test.afterEach(async ({ clearDB }) => {
    clearDB();
  });

  test('page loads and shows title', async ({ page }) => {
    await page.goto('/settings');
    await expect(page).toHaveTitle('Settings - Paperless NGX Dedupe');
    await expect(page.locator('main h1')).toHaveText('Settings');
  });

  test('page subtitle renders', async ({ page }) => {
    await page.goto('/settings');
    await expect(
      page.getByText('Configure Paperless-NGX connection and deduplication parameters.'),
    ).toBeVisible();
  });

  test('connection settings are environment-owned and never serialize credentials', async ({
    page,
  }) => {
    await page.goto('/settings');

    await expect(page.getByRole('heading', { name: 'Paperless-NGX Connection' })).toBeVisible();
    await expect(
      page.getByText('Connection settings are managed by environment variables.'),
    ).toBeVisible();
    await expect(page.locator('#paperless-url')).toHaveAttribute('readonly');
    await expect(page.locator('#api-token')).toHaveCount(0);
    await expect(page.locator('#username')).toHaveCount(0);
    await expect(page.locator('#password')).toHaveCount(0);
    expect(await page.content()).not.toContain('test-token-e2e');
    expect(await page.content()).not.toContain('./data/e2e-test.db');
  });

  test('connection action buttons render', async ({ page }) => {
    await page.goto('/settings');

    await expect(page.getByRole('button', { name: 'Test Connection' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0);
  });

  test('connection result is announced through an accessible live region', async ({ page }) => {
    await page.goto('/settings');

    await page.getByRole('button', { name: 'Test Connection' }).click();
    await expect(page.getByTestId('paperless-connection-status')).toContainText('Connected!');
  });

  test('failed Paperless connection test surfaces redacted category in the live region', async ({
    page,
  }) => {
    await page.route('**/api/v1/config/test-connection', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          data: {
            connected: false,
            category: 'authentication',
            message: 'Paperless-NGX authentication failed (authentication)',
            hint: 'Check PAPERLESS_API_TOKEN or PAPERLESS_USERNAME and PAPERLESS_PASSWORD.',
          },
        }),
      });
    });

    await page.goto('/settings');
    await page.getByRole('button', { name: 'Test Connection' }).click();

    const status = page.getByTestId('paperless-connection-status');
    await expect(status).toHaveAttribute('role', 'status');
    await expect(status).toContainText('authentication');
    await expect(status).toContainText('PAPERLESS_API_TOKEN');
  });

  test('AI settings accepts free-text custom model ID alongside presets and persists across reload', async ({
    page,
    request,
  }) => {
    const original = (await (await request.get('/api/v1/ai/config')).json()).data;
    try {
      await page.goto('/settings');
      await page.getByRole('tab', { name: 'AI Processing' }).click();

      const presetSelect = page.locator('#ai-model-preset');
      const modelInput = page.locator('#ai-model');

      await expect(presetSelect).toBeVisible();
      await expect(modelInput).toBeVisible();

      await presetSelect.selectOption('gpt-5.4-mini');
      await expect(modelInput).toHaveValue('gpt-5.4-mini');

      await modelInput.fill('custom-gateway/llama-3.3-70b');
      await expect(presetSelect).toHaveValue('__custom__');

      const saveResponse = page.waitForResponse(
        (res) => res.url().endsWith('/api/v1/ai/config') && res.request().method() === 'PUT',
      );
      await page.getByRole('button', { name: 'Save AI Configuration' }).click();
      expect((await saveResponse).ok()).toBe(true);

      await page.reload();
      await page.getByRole('tab', { name: 'AI Processing' }).click();
      await expect(page.locator('#ai-model')).toHaveValue('custom-gateway/llama-3.3-70b');
      await expect(page.locator('#ai-model-preset')).toHaveValue('__custom__');

      await page.locator('#ai-model').fill('   ');
      await page.getByRole('button', { name: 'Save AI Configuration' }).click();
      const modelError = page.locator('#ai-model-error');
      await expect(modelError).toBeVisible();
      await expect(modelError).toHaveText('Model ID is required');
    } finally {
      await request.put('/api/v1/ai/config', { data: original });
    }
  });

  for (const action of ['Save AI Configuration', 'Test AI Connection']) {
    test(`announces a missing Model ID on ${action}`, async ({ page }) => {
      const actionRequests: string[] = [];
      await page.route('**/api/v1/ai/**', async (route) => {
        if (route.request().method() === 'GET') return route.continue();
        actionRequests.push(route.request().url());
        return route.abort();
      });
      await page.goto('/settings');
      await page.getByRole('tab', { name: 'AI Processing' }).click();
      const model = page.getByRole('textbox', { name: 'Model ID', exact: true });
      const button = page.getByRole('button', { name: action, exact: true });
      const alert = page.getByRole('alert').filter({ hasText: 'Model ID is required' });

      await model.fill('   ');
      await expect(alert).toHaveCount(0);
      await button.click();
      await expect(model).toHaveAttribute('aria-invalid', 'true');
      await expect(model).toHaveAccessibleDescription(/Model ID is required/);
      await expect(alert).toHaveCount(1);
      await expect(button).toBeFocused();

      await model.fill('synthetic-model');
      await expect(model).not.toHaveAttribute('aria-invalid', 'true');
      await expect(alert).toHaveCount(0);
      expect(actionRequests).toEqual([]);
    });
  }

  test('AI connection test announces success and redacted failure category in live region', async ({
    page,
    request,
  }) => {
    const invalidRes = await request.post('/api/v1/ai/test-connection', {
      data: { apiKey: 'sk-client-supplied', baseURL: 'https://attacker.example.test' },
    });
    expect(invalidRes.status()).toBe(400);

    await page.goto('/settings');
    await page.getByRole('tab', { name: 'AI Processing' }).click();
    await page.locator('#ai-model').fill('custom-test-model');

    let capturedBody: unknown;
    await page.route('**/api/v1/ai/test-connection', async (route) => {
      capturedBody = route.request().postDataJSON();
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          data: {
            connected: true,
            model: 'custom-test-model',
            apiStyle: 'responses',
            usage: { promptTokens: 45, completionTokens: 20 },
          },
        }),
      });
    });

    await page.getByRole('button', { name: 'Test AI Connection' }).click();
    expect(capturedBody).toEqual({ model: 'custom-test-model' });
    const status = page.getByTestId('ai-connection-status');
    await expect(status).toHaveAttribute('role', 'status');
    await expect(status).toContainText('Connected! Model custom-test-model (responses)');

    await page.unroute('**/api/v1/ai/test-connection');
    await page.route('**/api/v1/ai/test-connection', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          data: {
            connected: false,
            category: 'api_style_mismatch',
            message: 'AI endpoint rejected the configured API style (api_style_mismatch)',
            hint: 'This endpoint may not support the Responses API. Try setting AI_OPENAI_API_STYLE=chat or verify the model ID.',
          },
        }),
      });
    });

    await page.getByRole('button', { name: 'Test AI Connection' }).click();
    await expect(status).toContainText('api_style_mismatch');
    await expect(status).toContainText('AI_OPENAI_API_STYLE=chat');
  });

  test('shows read-only maintenance, retention and storage reporting', async ({ page }) => {
    await page.goto('/settings');
    await page.getByRole('tab', { name: 'System & backup' }).click();
    const report = page.getByRole('region', { name: 'Maintenance report' });
    await expect(report).toBeVisible();
    await expect(report).toContainText('Active leases');
    await expect(report).toContainText('Terminal jobs');
    await expect(report).toContainText('Allocated database storage');
  });

  test('switches between focused settings sections', async ({ page }) => {
    await page.goto('/settings');
    await page.getByRole('tab', { name: 'AI Processing' }).click();
    await expect(page.getByRole('heading', { name: 'AI Processing' })).toBeVisible();
    await expect(page.getByRole('checkbox', { name: 'Flex Processing' })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Paperless-NGX Connection' })).toBeHidden();
    await page.getByRole('tab', { name: 'Connection' }).click();
    await expect(page.getByRole('heading', { name: 'Paperless-NGX Connection' })).toBeVisible();
  });

  test('settings accessibility: names the Protected tags textbox', async ({ page }) => {
    await page.goto('/settings');
    await page.getByRole('tab', { name: 'AI Processing' }).click();
    await page.getByRole('checkbox', { name: 'Protected tags:' }).check();
    await expect(page.getByRole('textbox', { name: 'Protected tags', exact: true })).toBeEnabled();
  });

  test('settings accessibility: the Automation link targets one tab panel', async ({ page }) => {
    await page.goto('/settings');
    await page.getByRole('tab', { name: 'Deduplication' }).click();
    await page.getByRole('button', { name: 'Show Advanced Settings' }).click();
    await page.getByRole('link', { name: 'Automation', exact: true }).click();

    await expect(page).toHaveURL('/settings#automation');
    await expect(page.getByRole('tab', { name: 'Automation', exact: true })).toHaveAttribute(
      'aria-controls',
      'automation',
    );
    await expect(page.locator('#automation')).toHaveCount(1);
    const panel = page.getByRole('tabpanel', { name: 'Automation', exact: true });
    await expect(panel).toHaveAttribute('id', 'automation');
    await expect(panel.getByRole('region', { name: 'Automation schedules' })).toBeVisible();
  });

  test('opens the Automation fragment on direct load and refresh', async ({ page }) => {
    await page.goto('/settings#automation');
    const automation = page.getByRole('tab', { name: 'Automation', exact: true });
    const panel = page.getByRole('tabpanel', { name: 'Automation', exact: true });
    await expect(automation).toHaveAttribute('aria-selected', 'true');
    await expect(panel).toBeVisible();

    await automation.press('Home');
    const connection = page.getByRole('tab', { name: 'Connection', exact: true });
    await expect(connection).toBeFocused();
    await expect(connection).toHaveAttribute('aria-selected', 'true');
    await expect(panel).toBeHidden();

    await page.reload();
    await expect(automation).toHaveAttribute('aria-selected', 'true');
    await expect(panel).toBeVisible();
  });

  test('reopens the Automation fragment on forward navigation', async ({ page }) => {
    await page.goto('/settings');
    const dedup = page.getByRole('tab', { name: 'Deduplication' });
    const automation = page.getByRole('tab', { name: 'Automation', exact: true });
    const panel = page.getByRole('tabpanel', { name: 'Automation', exact: true });
    await dedup.click();
    await page.getByRole('button', { name: 'Show Advanced Settings' }).click();
    const link = page.getByRole('link', { name: 'Automation', exact: true });
    await link.click();
    await expect(page).toHaveURL('/settings#automation');

    await page.goBack();
    await expect(page).toHaveURL('/settings');
    await dedup.click();
    await expect(panel).toBeHidden();

    await page.goForward();
    await expect(page).toHaveURL('/settings#automation');
    await expect(automation).toHaveAttribute('aria-selected', 'true');
    await expect(panel).toBeVisible();

    await dedup.click();
    await link.press('Enter');
    await expect(panel).toBeVisible();
  });

  for (const aliasesEnabled of [true, false]) {
    test(`settings accessibility: failed alias save reveals and focuses the field (mapping ${aliasesEnabled ? 'on' : 'off'})`, async ({
      page,
    }) => {
      await page.goto('/settings');
      await page.getByRole('tab', { name: 'AI Processing' }).click();
      const mapping = page.getByRole('checkbox', { name: 'Enable Tag Alias Mapping' });
      await mapping.check();
      const disclosure = page.getByRole('button', { name: /Tag Alias Map/ });
      await disclosure.click();
      const aliases = page.getByRole('textbox', { name: 'Tag Alias Map' });
      await aliases.fill('utilities: power-bill');
      await disclosure.click();
      if (!aliasesEnabled) await mapping.uncheck();
      await expect(aliases).toBeHidden();

      await page.getByRole('button', { name: 'Save AI Configuration' }).click();

      await expect(disclosure).toHaveAttribute('aria-expanded', 'true');
      await expect(aliases).toBeFocused();
      await expect(aliases).toHaveValue('utilities: power-bill');
      await expect(aliases).toHaveAccessibleDescription(
        '"utilities" must map to an array of aliases',
      );
      await expect(
        page.getByRole('alert').filter({ hasText: 'must map to an array of aliases' }),
      ).toBeVisible();
      if (!aliasesEnabled) await expect(mapping).not.toBeChecked();
    });
  }

  test('settings accessibility: announces invalid confidence weights', async ({ page }) => {
    await page.goto('/settings');
    await page.getByRole('tab', { name: 'Deduplication' }).click();
    await page.locator('#w-jaccard').fill('0');
    await page.locator('#w-fuzzy').fill('0');
    await expect(
      page.getByRole('alert').filter({ hasText: 'Weights must sum to 100' }),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Save Configuration' })).toBeDisabled();
  });

  test('dedup parameters section renders', async ({ page }) => {
    await page.goto('/settings');
    await page.getByRole('tab', { name: 'Deduplication' }).click();

    await expect(page.getByRole('heading', { name: 'Deduplication Parameters' })).toBeVisible();

    // Similarity threshold slider
    await expect(page.locator('#threshold')).toBeVisible();

    // Confidence weight labels
    await expect(page.getByText('Confidence Weights')).toBeVisible();
  });

  test('confidence weight sliders render', async ({ page }) => {
    await page.goto('/settings');
    await page.getByRole('tab', { name: 'Deduplication' }).click();

    await expect(page.locator('#w-jaccard')).toBeVisible();
    await expect(page.locator('#w-fuzzy')).toBeVisible();
  });

  test('weight sum indicator shows', async ({ page }) => {
    await page.goto('/settings');
    await page.getByRole('tab', { name: 'Deduplication' }).click();

    // Should show the sum
    await expect(page.getByText(/Sum: \d+\/100/)).toBeVisible();
  });

  test('save configuration button renders', async ({ page }) => {
    await page.goto('/settings');
    await page.getByRole('tab', { name: 'Deduplication' }).click();

    await expect(page.getByRole('button', { name: 'Save Configuration' })).toBeVisible();
  });

  test('advanced settings toggle works', async ({ page }) => {
    await page.goto('/settings');
    await page.getByRole('tab', { name: 'Deduplication' }).click();

    // Advanced settings should be hidden by default
    await expect(page.locator('#num-perms')).not.toBeVisible();

    // Click show advanced
    await page.locator('#dedup').getByRole('button', { name: 'Show Advanced Settings' }).click();

    // Advanced fields should now be visible
    await expect(page.locator('#num-perms')).toBeVisible();
    await expect(page.locator('#num-bands')).toBeVisible();
    await expect(page.locator('#ngram-size')).toBeVisible();
    await expect(page.locator('#min-words')).toBeVisible();
    await expect(page.locator('#fuzzy-sample')).toBeVisible();
    await expect(page.getByRole('checkbox', { name: 'Auto-analyze after sync' })).toHaveCount(0);
    await expect(
      page.getByText('To run analysis after each sync, enable the Analysis schedule under'),
    ).toBeVisible();

    // Click hide advanced
    await page.getByRole('button', { name: 'Hide Advanced Settings' }).click();
    await expect(page.locator('#num-perms')).not.toBeVisible();
  });

  test('Shift+Tab keeps a settings slider clear of the sticky tabs', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 660 });
    await page.goto('/settings');
    await page.getByRole('tab', { name: 'Deduplication' }).click();

    // Put the previous control where the pinned tabs would cover it after manual scrolling.
    const slider = page.locator('#w-fuzzy');
    await page
      .getByRole('button', { name: 'More information about Discriminative Penalty strength' })
      .focus();
    await slider.evaluate((element) => {
      const main = element.closest('main')!;
      const top = main.getBoundingClientRect().top;
      main.scrollTop += element.getBoundingClientRect().top - top - 12;
    });
    await page.keyboard.press('Shift+Tab');
    await expect(slider).toBeFocused();
    await expect
      .poll(() =>
        slider.evaluate((element) => {
          const { left, top, width, height } = element.getBoundingClientRect();
          return document.elementFromPoint(left + width / 2, top + height / 2) === element;
        }),
      )
      .toBe(true);
  });

  test('all five settings disclosures expose their expanded state', async ({ page }) => {
    await page.goto('/settings');
    await page.getByRole('tab', { name: 'Deduplication' }).click();
    const dedup = page.getByRole('tabpanel', { name: 'Deduplication' });
    const dedupAdvanced = dedup.getByRole('button', { name: /Advanced Settings/ });
    await expect(dedupAdvanced).toHaveAttribute('type', 'button');
    await expect(dedupAdvanced).toHaveAttribute('aria-expanded', 'false');
    await dedupAdvanced.click();
    await expect(dedupAdvanced).toHaveAttribute('aria-expanded', 'true');

    await page.getByRole('tab', { name: 'AI Processing' }).click();
    await page.getByRole('checkbox', { name: 'Enable Tag Alias Mapping' }).check();
    const ai = page.getByRole('tabpanel', { name: 'AI Processing' });
    for (const name of [
      /Prompt Template/,
      /Tag Alias Map/,
      /Advanced Settings/,
      /Per-Field Thresholds/,
    ]) {
      const disclosure = ai.getByRole('button', { name });
      await expect(disclosure).toHaveAttribute('type', 'button');
      await expect(disclosure).toHaveAttribute('aria-expanded', 'false');
      await disclosure.click();
      await expect(disclosure).toHaveAttribute('aria-expanded', 'true');
    }
  });

  test('deprecated autoAnalyze round trips while the settings form still saves', async ({
    page,
    request,
  }) => {
    const original = (await (await request.get('/api/v1/config/dedup')).json()).data;
    try {
      const update = await request.put('/api/v1/config/dedup', {
        data: { ...original, autoAnalyze: false },
      });
      expect(update.ok()).toBe(true);
      expect((await (await request.get('/api/v1/config/dedup')).json()).data.autoAnalyze).toBe(
        false,
      );
      await page.goto('/settings');
      await page.getByRole('tab', { name: 'Deduplication' }).click();
      const saved = page.waitForResponse(
        (r) => r.url().endsWith('/api/v1/config/dedup') && r.request().method() === 'PUT',
      );
      await page.getByRole('button', { name: 'Save Configuration' }).click();
      expect((await saved).ok()).toBe(true);
      expect((await (await request.get('/api/v1/config/dedup')).json()).data.autoAnalyze).toBe(
        false,
      );
      await page.locator('#dedup').getByRole('button', { name: 'Show Advanced Settings' }).click();
      await expect(page.getByRole('checkbox', { name: 'Auto-analyze after sync' })).toHaveCount(0);
      await page.locator('#dedup').getByRole('link', { name: 'Automation', exact: true }).click();
      await expect(page.getByRole('tab', { name: 'Automation', exact: true })).toHaveAttribute(
        'aria-selected',
        'true',
      );
    } finally {
      await request.put('/api/v1/config/dedup', { data: original });
    }
  });

  test('system information section renders', async ({ page }) => {
    await page.goto('/settings');
    await page.getByRole('tab', { name: 'System & backup' }).click();

    await expect(page.getByText('System Information')).toBeVisible();
    await expect(page.getByText('Database Path')).toHaveCount(0);
    await expect(page.getByText('Total Documents')).toBeVisible();
    await expect(page.getByText('Pending Groups')).toBeVisible();
  });

  test('keeps configuration import controls in view on a narrow screen', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 800 });
    await page.goto('/settings');
    await page.getByRole('tab', { name: 'System & backup' }).click();
    await page
      .getByRole('heading', { name: 'Import Configuration' })
      .evaluate((heading) => heading.scrollIntoView({ block: 'center' }));

    await expect(page.getByLabel('Configuration backup file')).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole('button', { name: 'Import', exact: true })).toBeInViewport({
      ratio: 1,
    });
  });

  test('downloads an accessible redacted diagnostics bundle without environment secrets', async ({
    page,
  }) => {
    await page.goto('/settings');
    await page.getByRole('tab', { name: 'System & backup' }).click();

    await expect(page.getByRole('heading', { name: 'Support diagnostics' })).toBeVisible();
    await expect(
      page.getByText('Only aggregate operational information is included.'),
    ).toBeVisible();

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('link', { name: 'Download diagnostics bundle' }).click(),
    ]);
    expect(download.suggestedFilename()).toBe('paperless-ngx-dedupe-diagnostics.json');
    const downloadPath = await download.path();
    expect(downloadPath).not.toBeNull();
    const body = await readFile(downloadPath!, 'utf8');

    expect(JSON.parse(body)).toMatchObject({
      formatVersion: 1,
      versions: { application: packageMetadata.version },
      readiness: { database: 'unknown', paperless: 'configured', ai: 'configured' },
      database: { sqliteUserVersion: 0 },
    });
    expect(JSON.parse(body).database).not.toHaveProperty('schemaVersion');
    expect(body).not.toContain('test-token-e2e');
    expect(body).not.toContain('http://localhost:18923');
    expect(body).not.toContain('./data/e2e-test.db');
  });

  test('both AI revert controls persist defaults across reload and preserve other settings', async ({
    page,
    request,
  }) => {
    const original = (await (await request.get('/api/v1/ai/config')).json()).data;
    try {
      const customPrompt = 'Custom E2E extraction prompt';
      const customAliases = 'utilities:\n  - power-bill';
      const seedRes = await request.put('/api/v1/ai/config', {
        data: {
          batchSize: 17,
          promptTemplate: customPrompt,
          tagAliasesEnabled: true,
          tagAliasMap: customAliases,
        },
      });
      expect(seedRes.ok()).toBe(true);

      await page.goto('/settings');
      await page.getByRole('tab', { name: 'AI Processing' }).click();

      await page.getByRole('button', { name: 'Show Custom Prompt Template' }).click();
      const promptInput = page.getByLabel('Prompt Template');
      await expect(promptInput).toHaveValue(customPrompt);

      const promptRevertResponse = page.waitForResponse(
        (res) => res.url().endsWith('/api/v1/ai/config') && res.request().method() === 'PUT',
      );
      await page
        .locator('#ai-processing')
        .getByRole('button', { name: 'Revert to Default' })
        .first()
        .click();
      expect((await promptRevertResponse).ok()).toBe(true);

      await expect(
        page.getByText('Prompt reverted to default. Reset processing history'),
      ).toBeVisible();
      await expect(promptInput).not.toHaveValue(customPrompt);
      await expect(promptInput).toHaveValue(/You are a document classification assistant/);

      await page.getByRole('button', { name: 'Show Custom Tag Alias Map' }).click();
      const aliasInput = page.getByLabel('Tag Alias Map', { exact: true });
      await expect(aliasInput).toHaveValue(customAliases);

      const aliasRevertResponse = page.waitForResponse(
        (res) => res.url().endsWith('/api/v1/ai/config') && res.request().method() === 'PUT',
      );
      await page
        .locator('#ai-processing')
        .getByRole('button', { name: 'Revert to Default' })
        .last()
        .click();
      expect((await aliasRevertResponse).ok()).toBe(true);

      await expect(
        page.getByText('Tag alias map reverted to default. Reset processing history'),
      ).toBeVisible();
      await expect(aliasInput).not.toHaveValue(customAliases);
      await expect(aliasInput).not.toHaveValue('');

      await page.reload();
      await page.getByRole('tab', { name: 'AI Processing' }).click();

      await expect(page.getByRole('button', { name: 'Show Prompt Template' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Show Tag Alias Map' })).toBeVisible();

      await page.getByRole('button', { name: 'Show Prompt Template' }).click();
      await expect(page.getByLabel('Prompt Template')).toHaveValue(
        /You are a document classification assistant/,
      );
      await page.getByRole('button', { name: 'Show Tag Alias Map' }).click();
      await expect(page.getByLabel('Tag Alias Map', { exact: true })).not.toHaveValue(
        customAliases,
      );
      await expect(page.getByLabel('Tag Alias Map', { exact: true })).not.toHaveValue('');

      const persisted = (await (await request.get('/api/v1/ai/config')).json()).data;
      expect(persisted.batchSize).toBe(17);
      expect(persisted.promptTemplate).not.toBe(customPrompt);
      expect(persisted.tagAliasMap).not.toBe(customAliases);
    } finally {
      await request.put('/api/v1/ai/config', { data: original });
    }
  });

  test('failed AI revert controls show an error rather than a success banner', async ({
    page,
    request,
  }) => {
    const original = (await (await request.get('/api/v1/ai/config')).json()).data;
    try {
      const customPrompt = 'Custom E2E retained prompt';
      const customAliases = 'receipts:\n  - till-slip';
      expect(
        (
          await request.put('/api/v1/ai/config', {
            data: {
              promptTemplate: customPrompt,
              tagAliasesEnabled: true,
              tagAliasMap: customAliases,
            },
          })
        ).ok(),
      ).toBe(true);

      await page.goto('/settings');
      await page.getByRole('tab', { name: 'AI Processing' }).click();

      await page.route('**/api/v1/ai/config', async (route) => {
        if (route.request().method() === 'PUT') {
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({
              error: { code: 'INTERNAL_ERROR', message: 'Reset failed on server' },
            }),
          });
          return;
        }
        await route.continue();
      });

      await page.getByRole('button', { name: 'Show Custom Prompt Template' }).click();
      await page
        .locator('#ai-processing')
        .getByRole('button', { name: 'Revert to Default' })
        .first()
        .click();

      await expect(
        page.locator('#ai-processing').getByRole('alert').filter({
          hasText: 'Reset failed on server',
        }),
      ).toBeVisible();
      await expect(page.getByText('Prompt reverted to default')).toHaveCount(0);
      await expect(page.getByLabel('Prompt Template')).toHaveValue(customPrompt);

      await page.getByRole('button', { name: 'Show Custom Tag Alias Map' }).click();
      await page
        .locator('#ai-processing')
        .getByRole('button', { name: 'Revert to Default' })
        .last()
        .click();

      await expect(
        page.locator('#ai-processing').getByRole('alert').filter({
          hasText: 'Reset failed on server',
        }),
      ).toBeVisible();
      await expect(page.getByText('Tag alias map reverted to default')).toHaveCount(0);
      await expect(page.getByLabel('Tag Alias Map', { exact: true })).toHaveValue(customAliases);

      await page.unroute('**/api/v1/ai/config');
      const persisted = (await (await request.get('/api/v1/ai/config')).json()).data;
      expect(persisted.promptTemplate).toBe(customPrompt);
      expect(persisted.tagAliasMap).toBe(customAliases);
    } finally {
      await request.put('/api/v1/ai/config', { data: original });
    }
  });

  test('configuration import updates both dedup and AI forms so saving does not overwrite imported values', async ({
    page,
    request,
  }) => {
    const originalDedup = (await (await request.get('/api/v1/config/dedup')).json()).data;
    const originalAi = (await (await request.get('/api/v1/ai/config')).json()).data;
    const originalBackup = await (await request.get('/api/v1/export/config.json')).json();

    try {
      expect(
        (
          await request.put('/api/v1/config/dedup', {
            data: { ...originalDedup, similarityThreshold: 0.72, minWords: 25 },
          })
        ).ok(),
      ).toBe(true);
      expect(
        (
          await request.put('/api/v1/ai/config', {
            data: {
              model: 'gpt-6-luna',
              processedTagName: 'pre-import-tag',
              addProcessedTag: false,
            },
          })
        ).ok(),
      ).toBe(true);

      await page.goto('/settings');
      await page.getByRole('tab', { name: 'System & backup' }).click();

      const importedBackup = {
        version: '1.0',
        exportedAt: new Date().toISOString(),
        appConfig: {
          ...originalBackup.appConfig,
          'ai.model': 'gpt-5.4-mini',
          'ai.processedTagName': 'imported-ai-tag',
          'ai.addProcessedTag': 'true',
        },
        dedupConfig: {
          ...originalDedup,
          similarityThreshold: 0.88,
          minWords: 45,
          excludedTagNames: ['imported-skip-tag'],
        },
      };

      await page.getByLabel('Configuration backup file').setInputFiles({
        name: 'config-backup.json',
        mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify(importedBackup)),
      });
      await page.getByRole('button', { name: 'Import', exact: true }).click();
      await expect(
        page.getByRole('status').filter({ hasText: /Imported \d+ config keys and dedup settings/ }),
      ).toBeVisible();

      await page.getByRole('tab', { name: 'Deduplication' }).click();
      await expect(page.locator('#threshold')).toHaveValue('88');
      await expect(page.locator('#excluded-tag-names')).toHaveValue('imported-skip-tag');
      await page.locator('#dedup').getByRole('button', { name: 'Show Advanced Settings' }).click();
      await expect(page.locator('#min-words')).toHaveValue('45');

      const dedupSave = page.waitForResponse(
        (res) => res.url().endsWith('/api/v1/config/dedup') && res.request().method() === 'PUT',
      );
      await page.getByRole('button', { name: 'Save Configuration' }).click();
      expect((await dedupSave).ok()).toBe(true);
      await expect(
        page.getByRole('status').filter({ hasText: 'Configuration saved' }),
      ).toBeVisible();

      await page.getByRole('tab', { name: 'AI Processing' }).click();
      await expect(page.locator('#ai-model')).toHaveValue('gpt-5.4-mini');
      await expect(page.getByLabel('Processed tag name')).toHaveValue('imported-ai-tag');

      const aiSave = page.waitForResponse(
        (res) => res.url().endsWith('/api/v1/ai/config') && res.request().method() === 'PUT',
      );
      await page.getByRole('button', { name: 'Save AI Configuration' }).click();
      expect((await aiSave).ok()).toBe(true);

      const finalDedup = (await (await request.get('/api/v1/config/dedup')).json()).data;
      expect(finalDedup.similarityThreshold).toBe(0.88);
      expect(finalDedup.minWords).toBe(45);
      expect(finalDedup.excludedTagNames).toEqual(['imported-skip-tag']);

      const finalAi = (await (await request.get('/api/v1/ai/config')).json()).data;
      expect(finalAi.model).toBe('gpt-5.4-mini');
      expect(finalAi.processedTagName).toBe('imported-ai-tag');
      expect(finalAi.addProcessedTag).toBe(true);
    } finally {
      await request.post('/api/v1/import/config', { data: originalBackup });
      await request.put('/api/v1/config/dedup', { data: originalDedup });
      await request.put('/api/v1/ai/config', { data: originalAi });
    }
  });

  test('one AI save persists the custom-field policy and extraction toggle', async ({
    page,
    request,
  }) => {
    const configUrl = '/api/v1/ai/config';
    const policyUrl = '/api/v1/ai/custom-fields/policy';
    const original = (await (await request.get(configUrl)).json()).data;
    try {
      await page.goto('/settings');
      await page.getByRole('tab', { name: 'AI Processing', exact: true }).click();
      const field = page.getByRole('checkbox', { name: /Sample reference/ });
      const extraction = page.getByRole('checkbox', { name: 'Custom Fields', exact: true });
      await field.check();
      await extraction.check();
      await page.getByLabel('Optional extraction guidance').fill('Use the final reference');
      const save = page.getByRole('button', { name: 'Save AI Configuration', exact: true });
      const saved = () =>
        page.waitForResponse(
          (res) => res.url().endsWith(configUrl) && res.request().method() === 'PUT',
        );
      const first = saved();
      await save.click();
      expect(
        (await first).ok(),
        'one save should persist the policy before enabling extraction',
      ).toBe(true);
      expect((await (await request.get(configUrl)).json()).data.extractCustomFields).toBe(true);
      expect((await (await request.get(policyUrl)).json()).data.policy).toEqual([
        expect.objectContaining({ fieldId: 71, guidance: 'Use the final reference' }),
      ]);

      await page.reload();
      await page.getByRole('tab', { name: 'AI Processing', exact: true }).click();
      await expect(field).toBeChecked();
      await expect(extraction).toBeChecked();
      await extraction.uncheck();
      await field.uncheck();
      await save.click();
      await expect(page.getByText('AI configuration saved', { exact: true })).toBeVisible();
      expect((await (await request.get(configUrl)).json()).data.extractCustomFields).toBe(false);
      expect((await (await request.get(policyUrl)).json()).data.policy).toEqual([]);
    } finally {
      await request.put(configUrl, { data: { extractCustomFields: false } });
      await request.put(policyUrl, { data: { fields: [] } });
      await request.put(configUrl, { data: original });
    }
  });

  test('live prompt preview shows paid-call notice, tests unsaved prompt without saving, and surfaces budget errors', async ({
    page,
    request,
  }) => {
    const invalidRes = await request.post('/api/v1/ai/prompt-preview', {
      data: {
        documentId: 'doc-1',
        promptTemplate: 'Test',
        apiKey: 'sk-client-supplied',
      },
    });
    expect(invalidRes.status()).toBe(400);

    const missingDocRes = await request.post('/api/v1/ai/prompt-preview', {
      data: {
        documentId: 'non-existent-doc-id',
        promptTemplate: 'Test prompt',
      },
    });
    expect(missingDocRes.status()).toBe(404);

    const originalAi = (await (await request.get('/api/v1/ai/config')).json()).data;
    const originalResults = (await (await request.get('/api/v1/ai/results')).json()).data;

    await page.goto('/settings');
    await page.getByRole('tab', { name: 'AI Processing' }).click();
    await page.getByRole('button', { name: 'Show Prompt Template' }).click();

    const previewPanel = page.getByTestId('prompt-preview-panel');
    await expect(previewPanel).toBeVisible();
    await expect(page.getByTestId('prompt-preview-paid-notice')).toContainText('paid AI API call');
    await expect(page.getByTestId('prompt-preview-paid-notice')).toContainText('monthly budget');

    // Search for a specific seeded document in the picker
    await page.locator('#prompt-preview-search').fill('Test Document 3');
    await previewPanel.getByRole('button', { name: 'Search', exact: true }).click();
    const docSelect = page.locator('#prompt-preview-document');
    await expect(docSelect).toContainText('#3 Test Document 3');

    // Edit prompt template without saving
    const unsavedPrompt = 'UNSAVED_E2E_PROMPT_DRAFT\n{{existing_tags}}';
    await page.getByLabel('Prompt Template').fill(unsavedPrompt);

    let capturedBody: Record<string, unknown> | null = null;
    let previewRequests = 0;
    await page.route('**/api/v1/ai/prompt-preview', async (route) => {
      previewRequests++;
      capturedBody = route.request().postDataJSON() as Record<string, unknown>;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          data: {
            ok: true,
            document: {
              id: capturedBody.documentId,
              paperlessId: 3,
              title: 'Test Document 3',
              correspondent: 'Charlie LLC',
              documentType: 'Contract',
              tags: ['important'],
              created: '2024-03-01',
            },
            model: 'gpt-6-luna',
            apiStyle: 'responses',
            suggestions: {
              title: 'Charlie Contract 2024',
              correspondent: 'Charlie LLC',
              documentType: 'Contract',
              tags: ['legal', '2024'],
              created: '2024-03-15',
              customFields: [],
            },
            confidence: {
              title: 0.94,
              correspondent: 0.96,
              documentType: 0.91,
              tags: 0.84,
              created: 0.92,
            },
            gates: {
              passes: true,
              fieldsPassing: ['title', 'correspondent', 'documentType', 'tags', 'created'],
              fieldsFailing: [],
              reasons: [],
            },
            usage: { promptTokens: 180, completionTokens: 36 },
            estimatedCostUsd: 0.0004,
            durationMs: 145,
          },
        }),
      });
    });

    await previewPanel.getByRole('button', { name: 'Test Prompt' }).click();

    const resultBox = page.getByTestId('prompt-preview-result');
    await expect(resultBox).toHaveAttribute('role', 'status');
    await expect(resultBox).toContainText('Charlie Contract 2024');
    await expect(resultBox).toContainText('legal, 2024');
    await expect(resultBox).toContainText('2024-03-01');
    await expect(resultBox).toContainText('2024-03-15');
    await expect(resultBox).toContainText('180 prompt + 36 completion tokens');
    await expect(resultBox).toContainText('$0.0004');

    expect(capturedBody).not.toBeNull();
    expect(capturedBody?.promptTemplate).toBe(unsavedPrompt);
    expect(capturedBody?.extractCreated).toBe(true);
    expect(typeof capturedBody?.documentId).toBe('string');

    const outdated = previewPanel.getByText(/preview is outdated/i);
    await page.getByLabel('Prompt Template').fill(`${unsavedPrompt}\nA newer draft`);
    await expect(outdated).toBeVisible();
    await page.getByLabel('Prompt Template').fill(unsavedPrompt);
    await expect(outdated).not.toBeVisible();
    await page.locator('#prompt-preview-search').fill('Test Document 2');
    await previewPanel.getByRole('button', { name: 'Search', exact: true }).click();
    await expect(docSelect).toContainText('#2 Test Document 2');
    await expect(outdated).toBeVisible();
    expect(previewRequests).toBe(1);

    // Budget exhausted failure renders redacted alert
    await page.unroute('**/api/v1/ai/prompt-preview');
    await page.route('**/api/v1/ai/prompt-preview', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          data: {
            ok: false,
            category: 'budget_exceeded',
            message: 'Monthly AI budget exhausted (budget_exceeded)',
            hint: 'Increase the AI monthly budget under Settings > Automation to run further AI requests.',
          },
        }),
      });
    });

    await previewPanel.getByRole('button', { name: 'Test Prompt' }).click();
    const errorBox = page.getByTestId('prompt-preview-error');
    await expect(errorBox).toHaveAttribute('role', 'alert');
    await expect(errorBox).toContainText('budget_exceeded');
    await expect(errorBox).toContainText('Settings > Automation');

    // Verify neither saved AI config nor AI results were modified
    const afterAi = (await (await request.get('/api/v1/ai/config')).json()).data;
    const afterResults = (await (await request.get('/api/v1/ai/results')).json()).data;
    expect(afterAi).toEqual(originalAi);
    expect(afterResults).toEqual(originalResults);
  });

  test('AI Document Date extraction is enabled by default and can be toggled off in Settings', async ({
    page,
    request,
  }) => {
    const original = (await (await request.get('/api/v1/ai/config')).json()).data;
    try {
      await page.goto('/settings');
      await page.getByRole('tab', { name: 'AI Processing', exact: true }).click();

      const dateToggle = page.getByRole('checkbox', { name: 'Document Date', exact: true });
      await expect(dateToggle).toBeChecked();

      await dateToggle.uncheck();
      const saveResponse = page.waitForResponse(
        (res) => res.url().endsWith('/api/v1/ai/config') && res.request().method() === 'PUT',
      );
      await page.getByRole('button', { name: 'Save AI Configuration', exact: true }).click();
      expect((await saveResponse).ok()).toBe(true);

      await page.reload();
      await page.getByRole('tab', { name: 'AI Processing', exact: true }).click();
      await expect(
        page.getByRole('checkbox', { name: 'Document Date', exact: true }),
      ).not.toBeChecked();
    } finally {
      await request.put('/api/v1/ai/config', { data: original });
    }
  });
});
