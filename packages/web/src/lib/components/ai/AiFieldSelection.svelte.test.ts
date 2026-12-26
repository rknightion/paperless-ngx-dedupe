import { describe, expect, it } from 'vitest';
import { render } from 'svelte/server';
import type { AiFieldSelection, AiInboxResultDetail } from '@paperless-dedupe/core';
import AiFieldSelectionComponent from './AiFieldSelection.svelte';

const baseResult = {
  id: 'result-comma',
  documentId: 'doc-1',
  paperlessId: 1,
  documentTitle: 'Doc 1',
  appliedStatus: 'pending_review',
  suggestedTitle: 'Invoice',
  suggestedCorrespondent: null,
  suggestedDocumentType: null,
  suggestedTags: ['Accounts, Europe', 'invoice'],
  suggestedCreated: null,
  suggestedCustomFields: [],
  currentTitle: 'Doc 1',
  currentCorrespondent: null,
  currentDocumentType: null,
  currentTags: ['Accounts, Europe'],
  currentCreated: null,
  currentCustomFields: [],
  confidence: { title: 0.9, correspondent: 0, documentType: 0, tags: 0.9, created: 0 },
  evidence: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  appliedAt: null,
  appliedFields: null,
  failureType: null,
  errorMessage: null,
} as unknown as AiInboxResultDetail;

const baseSelection: AiFieldSelection = {
  title: true,
  correspondent: false,
  documentType: false,
  tags: true,
  created: false,
  processedTag: false,
  customFieldIds: [],
};

const extractEnabled = {
  title: true,
  correspondent: true,
  documentType: true,
  tags: true,
  created: true,
  customFields: true,
  processedTag: false,
};

describe('AiFieldSelection', () => {
  it('renders comma-containing tags as distinct removable tokens rather than a comma-joined textbox', () => {
    const { body } = render(AiFieldSelectionComponent, {
      props: {
        result: baseResult,
        selection: baseSelection,
        draft: { tags: ['Accounts, Europe', 'receipt'] },
        extractEnabled,
        onchange: () => {},
      },
    });

    expect(body).toContain('aria-label="Remove tag Accounts, Europe"');
    expect(body).toContain('aria-label="Remove tag receipt"');
    expect(body).toContain('aria-label="Add tag"');
    expect(body).toContain('aria-label="Reset tags"');
    expect(body).not.toContain('Accounts, Europe, receipt');
  });
});
