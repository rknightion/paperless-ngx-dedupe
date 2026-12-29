import { test, expect } from './fixtures/test-app';

for (const mode of ['bulk', 'single'] as const) {
  test(`${mode} deletion conflict keeps the reviewed plan only when retryable`, async ({
    page,
    seedDB,
    clearDB,
  }) => {
    const { groupIds } = seedDB();
    let previewRequests = 0;
    const submittedTokens: string[] = [];
    await page.route('**/api/v1/batch/delete-non-primary/preview', (route) => {
      const body = route.request().postDataJSON();
      return route.fulfill({
        json: {
          data: {
            planToken: `synthetic-retry-plan-${++previewRequests}`,
            expiresAt: '2099-01-01T00:00:00Z',
            groupCount: 1,
            documentCount: 1,
            groups: [
              {
                groupId: body.groupIds[0],
                primaryPaperlessId: 101,
                primaryDocument: { title: 'Synthetic original' },
                nonPrimaryDocuments: [{ documentId: 'synthetic-copy', paperlessId: 102 }],
                ...(body.mergeMetadata
                  ? { merge: { addTags: ['Synthetic retry tag'], addCustomFieldNames: [] } }
                  : {}),
              },
            ],
          },
        },
      });
    });
    await page.route('**/api/v1/batch/delete-non-primary', (route) => {
      submittedTokens.push(route.request().postDataJSON().planToken);
      const retryable = submittedTokens.length === 1;
      return route.fulfill({
        status: 409,
        json: {
          error: {
            code: retryable ? 'JOB_ALREADY_RUNNING' : 'CONFLICT',
            message: retryable ? 'The operation is already running' : 'Conflict',
            retryable,
          },
        },
      });
    });

    try {
      await page.goto(mode === 'bulk' ? '/duplicates' : `/duplicates/${groupIds[0]}`);
      const trigger = page.getByRole('button', {
        name: mode === 'bulk' ? 'Delete Non-Primary' : 'Delete Duplicates',
        exact: true,
      });
      if (mode === 'bulk') await page.locator('tbody tr').first().getByRole('checkbox').check();
      await trigger.click();

      const preview = page.getByRole('dialog', {
        name: mode === 'bulk' ? 'Review documents to delete' : 'Delete Non-Primary Documents',
        exact: true,
      });
      const metadata = preview.getByLabel('Copy missing tags and metadata to the kept document');
      const review = preview.getByLabel('I reviewed this exact deletion list');
      const kept = preview.getByRole('heading', { name: 'Primary kept: Synthetic original' });
      const deleteButton = preview.getByRole('button', {
        name: mode === 'bulk' ? 'Delete 1 document' : 'Delete Documents',
        exact: true,
      });
      const submit = async () => {
        await deleteButton.click();
        if (mode === 'bulk') {
          await page
            .getByRole('dialog', { name: 'Confirm deletion of reviewed documents' })
            .getByRole('button', { name: 'Move documents to recycle bin' })
            .click();
        }
      };

      await expect(kept).toBeVisible();
      await metadata.check();
      if (mode === 'bulk') await review.check();
      await submit();

      await expect(preview.getByRole('alert')).toContainText(/already running.*then retry/i);
      await expect(kept).toBeVisible();
      await expect(preview.getByText('Synthetic retry tag')).toBeVisible();
      await expect(metadata).toBeChecked();
      if (mode === 'bulk') await expect(review).toBeChecked();
      await expect(deleteButton).toBeEnabled();
      expect(previewRequests).toBe(2);
      expect(submittedTokens).toEqual(['synthetic-retry-plan-2']);
      await submit();

      await expect(page.getByRole('alert')).toContainText('expired or conflicts');
      expect(submittedTokens).toEqual(['synthetic-retry-plan-2', 'synthetic-retry-plan-2']);
      expect(previewRequests).toBe(2);
      if (mode === 'bulk') {
        await expect(kept).toHaveCount(0);
        await expect(review).toHaveCount(0);
        await expect(deleteButton).toHaveCount(0);
        await expect(preview.getByRole('button', { name: 'Review selection again' })).toBeVisible();
      } else {
        await expect(preview).toBeHidden();
        await trigger.click();
        await expect(metadata).not.toBeChecked();
        await expect(kept).toBeVisible();
        expect(previewRequests).toBe(3);
      }
    } finally {
      clearDB();
    }
  });

  test(`previews missing metadata in the ${mode} confirmation before submitting the frozen deletion plan`, async ({
    page,
    seedDB,
    clearDB,
  }) => {
    const seed = seedDB();
    const previews: Array<{ groupIds: string[]; mergeMetadata?: boolean }> = [];
    const executions: unknown[] = [];
    await page.route('**/api/v1/batch/delete-non-primary/preview', async (route) => {
      const body = route.request().postDataJSON();
      previews.push(body);
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          data: {
            planToken: 'synthetic-reviewed-merge-plan-token-0001',
            expiresAt: '2099-01-01T00:00:00Z',
            groupCount: 1,
            documentCount: 1,
            groups: [
              {
                groupId: body.groupIds[0],
                primaryPaperlessId: 101,
                nonPrimaryDocuments: [{ documentId: 'synthetic-copy', paperlessId: 102 }],
                ...(body.mergeMetadata
                  ? {
                      merge: {
                        addTags: ['Synthetic tag'],
                        setCorrespondent: 'Synthetic supplier',
                        setDocumentType: 'Synthetic type',
                        addCustomFieldNames: ['Reference'],
                      },
                    }
                  : {}),
              },
            ],
          },
        }),
      });
    });
    await page.route('**/api/v1/batch/delete-non-primary', async (route) => {
      executions.push(route.request().postDataJSON());
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({ data: {} }),
      });
    });
    try {
      if (mode === 'bulk') {
        await page.goto('/duplicates');
        await page.locator('tbody tr').first().locator('input[type="checkbox"]').check();
        await page.getByRole('button', { name: 'Delete Non-Primary' }).click();
      } else {
        await page.goto(`/duplicates/${seed.groupIds[0]}`);
        await page.getByRole('button', { name: 'Delete Duplicates' }).click();
      }
      const dialog = page.getByRole('dialog', {
        name: mode === 'bulk' ? 'Review documents to delete' : 'Delete Non-Primary Documents',
        exact: true,
      });
      const option = dialog.getByLabel('Copy missing tags and metadata to the kept document');
      await expect(option).not.toBeChecked();
      await option.check();
      for (const text of ['Synthetic tag', 'Synthetic supplier', 'Synthetic type', 'Reference'])
        await expect(dialog).toContainText(text);
      expect(previews.at(-1)?.mergeMetadata).toBe(true);
      const deleteButton = dialog.getByRole('button', {
        name: mode === 'bulk' ? 'Delete 1 document' : 'Delete Documents',
        exact: true,
      });
      if (mode === 'bulk') await dialog.getByLabel('I reviewed this exact deletion list').check();
      await expect(deleteButton).toBeEnabled();
      expect(executions).toEqual([]);
      await option.uncheck();
      if (mode === 'bulk') {
        await expect(dialog.getByText('Synthetic tag')).toHaveCount(0);
        await dialog.getByLabel('I reviewed this exact deletion list').check();
        expect(previews.at(-1)).not.toHaveProperty('mergeMetadata');
      }
      await expect(deleteButton).toBeEnabled();
      await option.check();
      await expect(dialog).toContainText('Reference');
      if (mode === 'bulk') await dialog.getByLabel('I reviewed this exact deletion list').check();
      await deleteButton.click();
      if (mode === 'bulk')
        await page
          .getByRole('dialog', { name: 'Confirm deletion of reviewed documents', exact: true })
          .getByRole('button', { name: 'Move documents to recycle bin', exact: true })
          .click();
      await expect
        .poll(() => executions)
        .toEqual([{ planToken: 'synthetic-reviewed-merge-plan-token-0001', confirm: true }]);
    } finally {
      clearDB();
    }
  });
}
