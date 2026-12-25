import { type AutomationSettings } from '@paperless-dedupe/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const core = vi.hoisted(() => ({
  getAiStats: vi.fn(),
  getAutomationSettings: vi.fn(),
  getDashboard: vi.fn(),
  getDuplicateStats: vi.fn(),
  getFirstRunChecklist: vi.fn(),
  getFirstRunChecklistDismissed: vi.fn(),
  listJobs: vi.fn(),
  PaperlessClient: vi.fn(),
}));

vi.mock('@paperless-dedupe/core', () => core);

import { load } from '../../../routes/+page.server.js';

const config = { AI_ENABLED: false };
const locals = { config, db: {}, sqlite: {} };
type LoadedOverview = {
  readiness: {
    paperless: { status: string; apiVersion: string | null; category?: string | null };
  };
};

describe('overview page loader (#1301 AC4 non-blocking readiness)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    core.getDashboard.mockReturnValue({
      readiness: {
        lastSyncAt: null,
        lastAnalysisAt: null,
        analysisStale: false,
        failedJobCount: 0,
        pendingDuplicateGroups: 0,
        pendingAiResults: 0,
      },
    });
    core.getAutomationSettings.mockReturnValue({
      schedules: {
        sync: {
          task: 'sync',
          enabled: false,
          cadence: { kind: 'manual' },
          timezone: 'UTC',
          nextRunAt: null,
        },
        analysis: {
          task: 'analysis',
          enabled: false,
          cadence: { kind: 'manual' },
          timezone: 'UTC',
          nextRunAt: null,
        },
        ai_processing: {
          task: 'ai_processing',
          enabled: false,
          cadence: { kind: 'manual' },
          timezone: 'UTC',
          nextRunAt: null,
        },
      },
      ai: { monthlyBudgetUsd: 0, maxDocumentsPerRun: 25, reviewOnly: true },
    } satisfies AutomationSettings);
    core.getDuplicateStats.mockReturnValue({});
    core.listJobs.mockReturnValue([]);
    core.getFirstRunChecklistDismissed.mockReturnValue(false);
    core.getFirstRunChecklist.mockReturnValue({
      steps: [],
      doneCount: 0,
      allDone: false,
      dismissed: false,
      visible: true,
      regressed: [],
    });
  });

  it('returns immediately in checking state without blocking SSR on PaperlessClient', () => {
    const result = load({ locals } as never) as LoadedOverview;

    expect(core.PaperlessClient).not.toHaveBeenCalled();
    expect(result.readiness.paperless).toEqual({
      status: 'checking',
      apiVersion: null,
      category: null,
      message: null,
    });
  });

  it('avoids flashing dismissed checklist regression while live probe is pending', () => {
    core.getFirstRunChecklistDismissed.mockReturnValue(true);

    load({ locals } as never);

    expect(core.getFirstRunChecklist).toHaveBeenCalledWith(
      {},
      { paperlessConnected: true, synced: false, analysed: false },
    );
  });
});
