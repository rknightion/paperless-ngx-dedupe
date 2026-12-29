import { describe, expect, it } from 'vitest';
import { render } from 'svelte/server';
import GroupPreviewModal from './GroupPreviewModal.svelte';

const props = {
  open: true,
  groupId: 'synthetic-group',
  groupTitle: 'Synthetic group',
  confidenceScore: 0.95,
  paperlessUrl: 'https://paperless.example.invalid',
  onclose: () => {},
};

describe('GroupPreviewModal detail link', () => {
  it('preserves the inbox return query in the preview detail link', () => {
    const detailHref =
      '/duplicates/synthetic-group?returnParams=queue%3Dpending%26correspondent%3DTest%2BCorp%26limit%3D10';
    const propsWithHref = { ...props, detailHref };
    const { body } = render(GroupPreviewModal, { props: propsWithHref });
    expect(body).toContain(`href="${detailHref}"`);
  });

  it('links straight to detail when opened without an inbox return query', () => {
    const { body } = render(GroupPreviewModal, { props });
    expect(body).toContain('href="/duplicates/synthetic-group"');
  });
});
