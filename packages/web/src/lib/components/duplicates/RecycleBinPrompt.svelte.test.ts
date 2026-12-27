import { describe, expect, it, vi } from 'vitest';
import { render } from 'svelte/server';

const pageState = vi.hoisted(() => ({
  data: { readOnly: false },
}));

vi.mock('$app/env', () => ({ browser: false }));
vi.mock('$app/navigation', () => ({ invalidateAll: vi.fn() }));
vi.mock('$app/state', () => ({ page: pageState }));

import ModalDialog from '../ui/ModalDialog.svelte';
import RecycleBinPrompt from './RecycleBinPrompt.svelte';
import UndoDeletion from './UndoDeletion.svelte';

describe('RecycleBinPrompt and UndoDeletion rendering', () => {
  it('renders UndoDeletion as disabled when coordinated busy state sets disabled=true', () => {
    pageState.data.readOnly = false;
    const { body } = render(UndoDeletion, {
      props: {
        run: { planId: 'plan-1', documentsDeleted: 2, groupCount: 1 },
        disabled: true,
      },
    });

    expect(body).toMatch(/<button[^>]*disabled[^>]*>[\s\S]*Undo[\s\S]*<\/button>/);
  });

  it('renders RecycleBinPrompt with UndoDeletion and loading status on initial render', () => {
    pageState.data.readOnly = false;
    const { body } = render(RecycleBinPrompt, {
      props: {
        deletionRun: { planId: 'plan-1', documentsDeleted: 2, groupCount: 1 },
        onclose: () => {},
      },
    });

    expect(body).toContain('Paperless-NGX Recycle Bin');
    expect(body).toContain('Loading recycle bin status...');
    expect(body).toContain('Undo');
    expect(body).toContain('Close');
  });

  it('renders ModalDialog cleanly when closeDisabled is true', () => {
    const { body } = render(ModalDialog, {
      props: {
        open: true,
        title: 'Delete Complete',
        closeDisabled: true,
        onclose: () => {},
      },
    });

    expect(body).toContain('Delete Complete');
  });
});
