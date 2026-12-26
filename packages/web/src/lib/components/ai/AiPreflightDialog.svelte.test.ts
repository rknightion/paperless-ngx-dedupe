import { describe, expect, it, vi } from 'vitest';
import { render } from 'svelte/server';

vi.mock('$app/state', () => ({
  page: { data: { readOnly: false } },
}));

import AiPreflightDialog from './AiPreflightDialog.svelte';
import { describeAiOverrides } from './AiReviewStore.svelte';

describe('AiPreflightDialog', () => {
  it('renders both document title and a custom field named Title without duplicate-key errors', () => {
    const editedFields = describeAiOverrides(
      {
        'result-1': {
          title: 'Edited document title',
          customFields: [{ fieldId: 12, value: 'Dr.' }],
        },
      },
      [
        {
          id: 'result-1',
          documentTitle: 'Doc 1',
          suggestedCustomFields: [
            { fieldId: 12, fieldName: 'Title', value: 'Mr.', confidence: 0.9, evidence: 'Header' },
          ],
        },
      ],
    );

    const { body } = render(AiPreflightDialog, {
      props: {
        open: true,
        loading: false,
        preflight: {
          totalDocuments: 1,
          fieldsChanged: {
            title: 1,
            correspondent: 0,
            documentType: 0,
            tags: 0,
            created: 0,
            customFields: 1,
          },
          newEntitiesCreated: { correspondents: [], documentTypes: [], tags: [] },
          skippedEntities: { correspondents: [], documentTypes: [], tags: [] },
          lowConfidenceCount: 0,
          noOpCount: 0,
          destructiveClearCount: 0,
          tagsRemoved: 0,
          documentsLosingTags: 0,
          confidenceDistribution: { high: 1, medium: 0, low: 0 },
        },
        editedFields,
        onconfirm: () => {},
        oncancel: () => {},
      },
    });

    expect(body).toContain('Edited document title');
    expect(body).toContain('Dr.');
  });

  it('renders comma-containing edited tags as distinct tokens in preflight preview', () => {
    const editedFields = describeAiOverrides(
      {
        'result-1': {
          tags: ['Accounts, Europe', 'receipt'],
        },
      },
      [
        {
          id: 'result-1',
          documentTitle: 'Doc 1',
          suggestedCustomFields: [],
        },
      ],
    );

    const { body } = render(AiPreflightDialog, {
      props: {
        open: true,
        loading: false,
        preflight: {
          totalDocuments: 1,
          fieldsChanged: {
            title: 0,
            correspondent: 0,
            documentType: 0,
            tags: 1,
            created: 0,
            customFields: 0,
          },
          newEntitiesCreated: { correspondents: [], documentTypes: [], tags: ['Accounts, Europe'] },
          skippedEntities: { correspondents: [], documentTypes: [], tags: [] },
          lowConfidenceCount: 0,
          noOpCount: 0,
          destructiveClearCount: 0,
          tagsRemoved: 0,
          documentsLosingTags: 0,
          confidenceDistribution: { high: 1, medium: 0, low: 0 },
        },
        editedFields,
        onconfirm: () => {},
        oncancel: () => {},
      },
    });

    expect(body).toContain('>Accounts, Europe<');
    expect(body).toContain('>receipt<');
    expect(body).not.toContain('Accounts, Europe, receipt');
  });
});
