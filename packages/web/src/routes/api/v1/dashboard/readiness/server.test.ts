import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getDashboard: vi.fn(),
  getFirstRunChecklist: vi.fn(),
  checkPaperlessReadiness: vi.fn(),
}));

vi.mock('@paperless-dedupe/core', () => ({
  getDashboard: mocks.getDashboard,
  getFirstRunChecklist: mocks.getFirstRunChecklist,
}));

vi.mock('@paperless-dedupe/core/paperless/readiness', () => ({
  checkPaperlessReadiness: mocks.checkPaperlessReadiness,
}));

import { GET } from './+server';

describe('GET /api/v1/dashboard/readiness', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getDashboard.mockReturnValue({
      readiness: {
        lastSyncAt: '2026-01-01T00:00:00Z',
        lastAnalysisAt: null,
      },
    });
    mocks.getFirstRunChecklist.mockReturnValue({
      steps: [],
      doneCount: 2,
      allDone: false,
      dismissed: false,
      visible: true,
      regressed: [],
    });
  });

  it('returns live Paperless readiness and updates checklist state', async () => {
    mocks.checkPaperlessReadiness.mockResolvedValue({
      status: 'connected',
      apiVersion: '5',
      category: null,
      message: null,
    });

    const response = await GET({ locals: { db: {}, config: {} } } as never);
    expect(response.status).toBe(200);
    expect(mocks.getFirstRunChecklist).toHaveBeenCalledWith(
      {},
      { paperlessConnected: true, synced: true, analysed: false },
    );
    await expect(response.json()).resolves.toMatchObject({
      data: {
        paperless: { status: 'connected', apiVersion: '5' },
        firstRunChecklist: { doneCount: 2, visible: true },
      },
    });
  });

  it('returns redacted failure category when Paperless is unavailable', async () => {
    mocks.checkPaperlessReadiness.mockResolvedValue({
      status: 'unavailable',
      apiVersion: null,
      category: 'timeout',
      message: 'Paperless-NGX connection timed out (timeout)',
    });

    const response = await GET({ locals: { db: {}, config: {} } } as never);
    expect(response.status).toBe(200);
    expect(mocks.getFirstRunChecklist).toHaveBeenCalledWith(
      {},
      { paperlessConnected: false, synced: true, analysed: false },
    );
    await expect(response.json()).resolves.toMatchObject({
      data: {
        paperless: {
          status: 'unavailable',
          apiVersion: null,
          category: 'timeout',
          message: 'Paperless-NGX connection timed out (timeout)',
        },
      },
    });
  });
});
