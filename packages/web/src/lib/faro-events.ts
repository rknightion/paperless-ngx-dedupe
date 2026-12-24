import { faro } from '@grafana/faro-web-sdk';

// ── Helpers ──────────────────────────────────────────────────────────

function pushEvent(name: string, attributes?: Record<string, string>) {
  faro.api?.pushEvent(name, attributes);
}

/**
 * Start a Faro User Action — groups all subsequent signals (fetch calls,
 * errors, logs, traces) that occur during a multi-step user interaction
 * into one correlated unit. The action auto-completes when signal activity stops.
 */
function startAction(name: string, attributes?: Record<string, string>) {
  faro.api?.startUserAction?.(name, attributes);
}

function pushMeasurement(type: string, values: Record<string, number>) {
  faro.api?.pushMeasurement({ type, values });
}

function str(v: unknown): string {
  return String(v ?? '');
}

/** Returns a stop function that, when called, pushes a duration measurement. */
export function startTimer(measurementType: string): () => void {
  const start = performance.now();
  return () => {
    pushMeasurement(measurementType, { duration_ms: Math.round(performance.now() - start) });
  };
}

// ── Sync ─────────────────────────────────────────────────────────────

export function trackSyncStarted(opts: { force: boolean; purge: boolean }) {
  startAction('sync', { force: str(opts.force), purge: str(opts.purge) });
  pushEvent('sync_started', { force: str(opts.force), purge: str(opts.purge) });
}

export function trackSyncFailed(error: string) {
  pushEvent('sync_failed', { error });
}

// ── Analysis ─────────────────────────────────────────────────────────

export function trackAnalysisStarted(opts: { force: boolean }) {
  startAction('analysis', { force: str(opts.force) });
  pushEvent('analysis_started', { force: str(opts.force) });
}

export function trackAnalysisFailed(error: string) {
  pushEvent('analysis_failed', { error });
}

// ── Duplicates ───────────────────────────────────────────────────────

export function trackDuplicatesBulkAction(action: string, groupCount: number) {
  pushEvent('duplicates_bulk_action', { action, group_count: str(groupCount) });
}

export function trackCsvExported() {
  pushEvent('csv_exported');
}

export function trackPurgeDeleted(count: number) {
  startAction('purge_deleted', { count: str(count) });
  pushEvent('purge_deleted', { count: str(count) });
}

// ── Group Detail ─────────────────────────────────────────────────────

export function trackGroupViewed(opts: {
  groupId: string;
  memberCount: number;
  confidenceScore: number;
  status: string;
}) {
  pushEvent('duplicate_group_viewed', {
    group_id: opts.groupId,
    member_count: str(opts.memberCount),
    confidence_score: str(opts.confidenceScore),
    status: opts.status,
  });
}

export function trackMemberAction(
  action: 'set_primary' | 'remove' | 'delete_from_paperless',
  opts: { groupId: string; memberId: string },
) {
  pushEvent('member_action', { action, group_id: opts.groupId, member_id: opts.memberId });
}

// ── Wizard ───────────────────────────────────────────────────────────

export function trackWizardStepChanged(step: number) {
  pushEvent('wizard_step_changed', { step: str(step) });
}

export function trackWizardThresholdSet(threshold: number, matchingGroups: number) {
  pushEvent('wizard_threshold_set', {
    threshold: str(threshold),
    matching_groups: str(matchingGroups),
  });
}

export function trackWizardExecuted(opts: {
  action: string;
  groupCount: number;
  success: boolean;
  errors?: number;
}) {
  startAction('wizard_execute', { action: opts.action, group_count: str(opts.groupCount) });
  pushEvent('wizard_executed', {
    action: opts.action,
    group_count: str(opts.groupCount),
    success: str(opts.success),
    errors: str(opts.errors ?? 0),
  });
}

// ── AI Processing ────────────────────────────────────────────────────

export function trackAiResultAction(
  action: 'apply' | 'reject' | 'reprocess',
  opts: { resultId: string; fieldsApplied?: string[] },
) {
  pushEvent('ai_result_action', {
    action,
    result_id: opts.resultId,
    fields_applied: (opts.fieldsApplied ?? []).join(','),
  });
}

export function trackAiBulkAction(opts: {
  action: 'apply' | 'reject';
  scope: 'selected' | 'all_matching';
  count: number;
}) {
  startAction(`ai_bulk_${opts.action}`, { scope: opts.scope, count: str(opts.count) });
  pushEvent('ai_bulk_action', {
    action: opts.action,
    scope: opts.scope,
    count: str(opts.count),
  });
}

// ── Settings ─────────────────────────────────────────────────────────

export function trackSettingsSaved(section: 'connection' | 'dedup' | 'ai') {
  pushEvent('settings_saved', { section });
}

export function trackConnectionTested(success: boolean) {
  pushEvent('connection_tested', { success: str(success) });
}

export function trackConfigExported() {
  pushEvent('config_exported');
}

export function trackConfigImported(success: boolean) {
  pushEvent('config_imported', { success: str(success) });
}
