import AxeBuilder from '@axe-core/playwright';
import Database from 'better-sqlite3';
import { DB_PATH, expect, test } from './fixtures/test-app';

function seedLargeGraph(): void {
  const db = new Database(DB_PATH);
  const now = '2026-01-15T00:00:00.000Z';
  const insertDoc = db.prepare(`
    INSERT INTO document (id, paperless_id, title, correspondent, document_type, processing_status, synced_at)
    VALUES (?, ?, ?, ?, ?, 'completed', ?)
  `);
  const insertGroup = db.prepare(`
    INSERT INTO duplicate_group (id, confidence_score, jaccard_similarity, fuzzy_text_ratio, algorithm_version, status, created_at, updated_at)
    VALUES (?, ?, 0.9, 0.88, 'v1', 'pending', ?, ?)
  `);
  const insertMember = db.prepare(`
    INSERT INTO duplicate_member (id, group_id, document_id, is_primary)
    VALUES (?, ?, ?, ?)
  `);

  db.transaction(() => {
    for (let g = 1; g <= 25; g++) {
      const padded = String(g).padStart(2, '0');
      const docAId = `graph-doc-${padded}-a`;
      const docBId = `graph-doc-${padded}-b`;
      const groupId = `graph-group-${padded}`;
      const paperlessA = 1000 + g * 2 - 1;
      const paperlessB = 1000 + g * 2;
      const confidence = Math.max(0.7, 0.99 - g * 0.005);

      insertDoc.run(docAId, paperlessA, `Graph Doc ${padded} Alpha`, 'Alpha Corp', 'Invoice', now);
      insertDoc.run(docBId, paperlessB, `Graph Doc ${padded} Beta`, 'Beta Corp', 'Receipt', now);
      insertGroup.run(groupId, confidence, now, now);
      insertMember.run(`graph-mem-${padded}-a`, groupId, docAId, 1);
      insertMember.run(`graph-mem-${padded}-b`, groupId, docBId, 0);
    }
  })();

  db.close();
}

test.describe('Charts and similarity graph accessibility', () => {
  test.afterEach(({ clearDB }) => {
    clearDB();
  });

  test('dashboard chart exposes an accessible label and collapsed View data table', async ({
    page,
    seedDB,
  }) => {
    seedDB();
    await page.goto('/');

    const chart = page.getByRole('img', { name: 'Confidence distribution bar chart' });
    await expect(chart).toBeVisible();

    const disclosure = page.locator('details').filter({ hasText: 'View data' }).first();
    await expect(disclosure).not.toHaveAttribute('open', '');

    const table = page.getByRole('table', {
      name: 'Confidence distribution by duplicate group count',
    });
    await expect(table).toBeHidden();

    const summary = disclosure.locator('summary');
    await summary.focus();
    await page.keyboard.press('Enter');

    await expect(disclosure).toHaveAttribute('open', '');
    await expect(table).toBeVisible();
    await expect(table.locator('th[scope="col"]')).toHaveText(['Confidence range', 'Groups']);
    await expect(table.getByRole('row', { name: /95-100% 1/ })).toBeVisible();
    await expect(table.getByRole('row', { name: /75-85% 1/ })).toBeVisible();
    await expect(table.getByRole('row', { name: /50-75% 1/ })).toBeVisible();

    const axeResults = await new AxeBuilder({ page }).analyze();
    expect(axeResults.violations).toEqual([]);
  });

  test('documents page exposes View data tables for all five analytics charts', async ({
    page,
    seedDB,
  }) => {
    seedDB();
    await page.goto('/documents');

    const expectedCharts = [
      {
        chartLabel: 'Documents over time line chart',
        caption: 'Documents over time by month',
        headers: ['Month', 'Documents'],
        rowMatch: /2024-09 2/,
      },
      {
        chartLabel: 'Word count distribution bar chart',
        caption: 'Word count distribution',
        headers: ['Word count range', 'Documents'],
        rowMatch: /0 - 100 10/,
      },
      {
        chartLabel: 'Top correspondents bar chart',
        caption: 'Top correspondents by document count',
        headers: ['Correspondent', 'Documents'],
        rowMatch: /Alice Corp 3/,
      },
      {
        chartLabel: 'Document types donut chart',
        caption: 'Document types distribution',
        headers: ['Document type', 'Documents', 'Share'],
        rowMatch: /Invoice 3 37\.5%/,
      },
      {
        chartLabel: 'Tag frequency treemap chart',
        caption: 'Tag frequency by document count',
        headers: ['Tag', 'Documents'],
        rowMatch: /finance 5/,
      },
    ];

    const summaries = page.locator('main details > summary');
    await expect(summaries).toHaveCount(expectedCharts.length);

    for (let i = 0; i < expectedCharts.length; i++) {
      const spec = expectedCharts[i];
      await expect(page.getByRole('img', { name: spec.chartLabel })).toBeVisible();

      const table = page.getByRole('table', { name: spec.caption });
      await expect(table).toBeHidden();

      const summary = summaries.nth(i);
      await summary.focus();
      await page.keyboard.press('Space');

      await expect(table).toBeVisible();
      await expect(table.locator('th[scope="col"]')).toHaveText(spec.headers);
      await expect(table.getByRole('row', { name: spec.rowMatch })).toBeVisible();
    }

    const axeResults = await new AxeBuilder({ page }).analyze();
    expect(axeResults.violations).toEqual([]);
  });

  test('wizard confidence chart updates its accessible label and View data table with threshold', async ({
    page,
    seedDB,
  }) => {
    seedDB();
    await page.goto('/duplicates/wizard');

    const chart = page.getByRole('img', {
      name: 'Confidence distribution bar chart at 95% minimum threshold',
    });
    await expect(chart).toBeVisible();

    const summary = page.locator('main details > summary').first();
    await summary.focus();
    await page.keyboard.press('Enter');

    const table = page.getByRole('table', {
      name: 'Confidence distribution by threshold status',
    });
    await expect(table).toBeVisible();
    await expect(table.locator('th[scope="col"]')).toHaveText([
      'Confidence range',
      'Groups',
      'Threshold status',
    ]);
    await expect(table.getByRole('row', { name: /95-100% 1 Included/ })).toBeVisible();
    await expect(table.getByRole('row', { name: /75-85% 1 Excluded/ })).toBeVisible();

    await page.getByRole('slider', { name: 'Minimum Confidence' }).fill('75');
    await expect(
      page.getByRole('img', {
        name: 'Confidence distribution bar chart at 75% minimum threshold',
      }),
    ).toBeVisible();
    await expect(table.getByRole('row', { name: /75-85% 1 Included/ })).toBeVisible();

    const axeResults = await new AxeBuilder({ page }).analyze();
    expect(axeResults.violations).toEqual([]);
  });

  test('similarity graph nodes and edges can be inspected by keyboard alone while preserving visual graph', async ({
    page,
    seedDB,
  }) => {
    const { groupIds } = seedDB();
    await page.goto('/duplicates/graph');

    // Existing visual graph remains rendered and labelled
    await expect(
      page.getByRole('img', {
        name: 'Similarity graph showing 5 documents and 4 connections',
      }),
    ).toBeVisible();

    const explorer = page.getByRole('region', { name: 'Keyboard graph explorer' });
    await expect(explorer).toBeVisible();

    // Tab to the first document node button in the explorer and activate via Enter
    const documentsList = explorer.getByRole('list', { name: 'Graph documents' });
    const firstDocButton = documentsList.getByRole('button', { name: /Test Document 1\b/ });
    await firstDocButton.focus();
    await expect(firstDocButton).toBeFocused();
    await page.keyboard.press('Enter');

    await expect(firstDocButton).toHaveAttribute('aria-pressed', 'true');
    const detailPanel = page.getByRole('complementary', { name: 'Selected item details' });
    await expect(detailPanel).toBeVisible();
    await expect(detailPanel.getByRole('heading', { name: 'Document Details' })).toBeVisible();
    await expect(detailPanel).toContainText('Test Document 1');
    await expect(detailPanel).toContainText('Alice Corp');
    await expect(detailPanel).toContainText('Invoice');

    // Move by Tab from document list into connection list and activate a connection via Space
    const connectionsList = explorer.getByRole('list', { name: 'Graph connections' });
    const ignoredEdgeButton = connectionsList
      .getByRole('button', {
        name: /Test Document [345] .* Test Document [345].*82\.0% confidence.*Ignored/,
      })
      .first();
    let reachedEdge = false;
    for (let step = 0; step < 15; step++) {
      await page.keyboard.press('Tab');
      if (await ignoredEdgeButton.evaluate((el) => document.activeElement === el)) {
        reachedEdge = true;
        break;
      }
    }
    expect(reachedEdge).toBe(true);
    await page.keyboard.press('Space');

    await expect(firstDocButton).toHaveAttribute('aria-pressed', 'false');
    await expect(ignoredEdgeButton).toHaveAttribute('aria-pressed', 'true');
    await expect(detailPanel.getByRole('heading', { name: 'Connection Details' })).toBeVisible();
    await expect(detailPanel).toContainText('82.0%');
    await expect(detailPanel).toContainText('Ignored');

    const viewGroupLink = detailPanel.getByRole('link', { name: 'View Group' });
    await expect(viewGroupLink).toHaveAttribute('href', `/duplicates/${groupIds[1]}`);

    const axeResults = await new AxeBuilder({ page }).analyze();
    expect(axeResults.violations).toEqual([]);

    // Close panel via keyboard Enter
    const closeButton = detailPanel.getByRole('button', { name: 'Close panel' });
    await closeButton.focus();
    await page.keyboard.press('Enter');
    await expect(detailPanel).toBeHidden();
  });

  test('similarity graph keyboard explorer bounds large graphs with pagination', async ({
    page,
  }) => {
    seedLargeGraph();
    await page.goto('/duplicates/graph');

    const explorer = page.getByRole('region', { name: 'Keyboard graph explorer' });
    const documentsList = explorer.getByRole('list', { name: 'Graph documents' });
    const connectionsList = explorer.getByRole('list', { name: 'Graph connections' });

    await expect(documentsList.getByRole('button')).toHaveCount(20);
    await expect(connectionsList.getByRole('button')).toHaveCount(20);
    await expect(explorer).toContainText('1-20 of 50');
    await expect(explorer).toContainText('1-20 of 25');

    const nextConnections = explorer.getByRole('button', { name: 'Next connections page' });
    await nextConnections.focus();
    await page.keyboard.press('Enter');

    await expect(explorer).toContainText('21-25 of 25');
    await expect(connectionsList.getByRole('button')).toHaveCount(5);

    const pageTwoConnection = connectionsList.getByRole('button').first();
    await pageTwoConnection.focus();
    await page.keyboard.press('Enter');

    const detailPanel = page.getByRole('complementary', { name: 'Selected item details' });
    await expect(detailPanel.getByRole('heading', { name: 'Connection Details' })).toBeVisible();
  });
});
