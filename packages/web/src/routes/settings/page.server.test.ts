import { describe, expect, it, vi } from 'vitest';
import type * as Core from '@paperless-dedupe/core';

vi.mock('@paperless-dedupe/core', async (importOriginal) => ({
  ...(await importOriginal<typeof Core>()),
  getDedupConfig: vi.fn(),
  getDashboard: vi.fn(() => ({ totalDocuments: 0, pendingGroups: 0 })),
  getAutomationSettings: vi.fn(),
  getWebhookSyncSettings: vi.fn(),
  getMaintenanceReport: vi.fn(),
}));

import { load } from './+page.server';

describe('settings page load', () => {
  it.each([undefined, 'https://paperless.example.test'])(
    'reports the public Paperless URL %j beside the API URL',
    async (publicUrl) => {
      const result = await load({
        locals: {
          db: {},
          sqlite: {},
          config: {
            PAPERLESS_URL: 'http://paperless.internal',
            PAPERLESS_PUBLIC_URL: publicUrl,
          },
        },
      } as never);

      expect(result).toMatchObject({
        connection: { url: 'http://paperless.internal', publicUrl },
      });
    },
  );
});
