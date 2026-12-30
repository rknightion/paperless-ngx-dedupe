<script lang="ts">
  import { SvelteMap } from 'svelte/reactivity';
  import {
    createDeletionPreview,
    formatPlanConflictMessage,
    formatRetryableJobConflictMessage,
    getDeletionPreviewRemainingMs,
    isDeletionPreviewExpired,
    isRetryableJobConflict,
    MAX_EXPIRY_TIMER_MS,
    type DuplicateDeletionPreview,
  } from '$lib/duplicate-deletion-preview';
  import {
    extractApiErrorMessage,
    fetchWizardGroupMembers,
    fetchWizardGroups,
    fetchWizardMatchCount,
    reconcileExcludedGroupsForThreshold,
    type ExcludedGroupEntry,
    type WizardGroupSummary,
  } from './wizard-helpers';
  import DeletionPlanList from '$lib/components/duplicates/DeletionPlanList.svelte';
  import { resolveBatchStatusFeedback } from '$lib/components/duplicates/duplicate-inbox-state';
  import ConfidenceLegend from '$lib/components/ui/ConfidenceLegend.svelte';
  import KeeperSelection from '$lib/components/duplicates/KeeperSelection.svelte';
  import UndoDeletion from '$lib/components/duplicates/UndoDeletion.svelte';
  import {
    deletionDisconnectedOutcome,
    resolveDeletionOutcome,
    resolveWizardDeletionSummary,
    type FeedbackTone,
    type UndoDeletionRun,
    type WorkflowOutcome,
  } from '$lib/job-workflows';
  let deletionRun = $state<UndoDeletionRun | null>(null);
  import { goto } from '$app/navigation';
  import type { DuplicateGroupMember } from '@paperless-dedupe/core';
  import {
    Button,
    Checkbox,
    ConfidenceBadge,
    EChart,
    GroupPreviewModal,
    ProgressBar,
    RichTooltip,
    ConfidenceTooltipContent,
    RecycleBinPrompt,
    Select,
    ThumbnailPreview,
    WizardGroupCard,
  } from '$lib/components';
  import { connectJobSSE } from '$lib/sse';
  import { readToken } from '$lib/theme/tokens';
  import {
    trackWizardStepChanged,
    trackWizardThresholdSet,
    trackWizardExecuted,
    startTimer,
  } from '$lib/faro-events';
  import ArrowDownIcon from 'phosphor-svelte/lib/ArrowDownIcon';
  import ArrowSquareOutIcon from 'phosphor-svelte/lib/ArrowSquareOutIcon';
  import ArrowUpIcon from 'phosphor-svelte/lib/ArrowUpIcon';
  import CheckCircleIcon from 'phosphor-svelte/lib/CheckCircleIcon';
  import EyeIcon from 'phosphor-svelte/lib/EyeIcon';
  import GridFourIcon from 'phosphor-svelte/lib/GridFourIcon';
  import ListIcon from 'phosphor-svelte/lib/ListIcon';
  import TrashIcon from 'phosphor-svelte/lib/TrashIcon';
  import WarningCircleIcon from 'phosphor-svelte/lib/WarningCircleIcon';
  import XCircleIcon from 'phosphor-svelte/lib/XCircleIcon';
  import { type EChartsOption } from 'echarts';

  let { data } = $props();
  const readOnly = $derived(data.readOnly === true);

  // ── Shared state ──────────────────────────────────────────────────────
  let step = $state(1);
  let stepHeading = $state<HTMLHeadingElement>();
  let previousStep = 1;
  let keeperBusy = $state(false);
  let threshold = $state(95);
  let lastReviewedThreshold: number | null = null;
  let matchCount = $state<number | null>(null);
  let totalMemberCountAll = $state<number | null>(null);
  let isLoadingCount = $state(false);
  let matchCountError = $state<string | null>(null);
  let matchCountGeneration = 0;

  // Step 2
  let sortBy = $state<'confidence' | 'created_at' | 'member_count'>('confidence');
  let sortOrder = $state<'asc' | 'desc'>('desc');
  let groups = $state<WizardGroupSummary[]>([]);
  let groupsTotal = $state(0);
  let groupsOffset = $state(0);
  const excludedGroups = new SvelteMap<string, ExcludedGroupEntry>();
  let exclusionNotice = $state<string | null>(null);
  let isLoadingGroups = $state(false);
  let groupsError = $state<string | null>(null);
  let groupsGeneration = 0;
  let viewMode = $state<'condensed' | 'expanded'>('condensed');

  // Expanded view member cache
  const memberCache = new SvelteMap<string, DuplicateGroupMember[]>();
  const memberErrors = new SvelteMap<string, string>();
  let memberCacheGeneration = 0;

  // Preview modal
  let previewGroupId: string | null = $state(null);
  let previewGroupTitle = $state('');
  let previewConfidenceScore = $state(0);

  // Step 3
  let selectedAction = $state<'false_positive' | 'ignored' | 'delete'>('false_positive');

  // Step 4
  let confirmedStatusGroupIds = $state<string[] | null>(null);
  let statusIssue = $state<{ kind: 'load' | 'count' | 'conflict'; message: string } | null>(null);
  let statusSelectionController: AbortController | null = null;
  let confirmChecks = $state({ understand: false, irreversible: false });
  let mergeMetadata = $state(false);
  let deletionPreview = $state<DuplicateDeletionPreview | null>(null);
  let deletionPreviewLoading = $state(false);
  let deletionPreviewError = $state<string | null>(null);
  let deletionExecutionError = $state<string | null>(null);
  let deletionPreviewExpired = $state(false);
  let previewGeneration = 0;
  let previewController: AbortController | null = null;

  // Step 5-6
  let executionProgress = $state(0);
  let executionMessage = $state('');
  let executionResult = $state<{
    outcome: WorkflowOutcome;
    success: boolean;
    tone?: FeedbackTone;
    heading?: string;
    summary?: string;
    processed: number;
    errors: string[];
  } | null>(null);
  let showRecycleBinSection = $state(false);
  let executionStream: ReturnType<typeof connectJobSSE> | null = null;

  $effect(() => {
    return () => {
      executionStream?.close();
      previewController?.abort();
      statusSelectionController?.abort();
    };
  });

  // ── Derived values ────────────────────────────────────────────────────
  const selectedCount = $derived(Math.max(0, groupsTotal - excludedGroups.size));
  const excludedMemberCount = $derived(
    [...excludedGroups.values()].reduce((sum, entry) => sum + entry.memberCount, 0),
  );
  const selectedMemberCount = $derived(
    totalMemberCountAll !== null ? Math.max(0, totalMemberCountAll - excludedMemberCount) : null,
  );
  const estimatedDeleteCount = $derived(
    selectedMemberCount !== null ? Math.max(0, selectedMemberCount - selectedCount) : null,
  );
  const step4GroupCount = $derived(
    selectedAction === 'delete'
      ? (deletionPreview?.groupCount ?? selectedCount)
      : (confirmedStatusGroupIds?.length ?? selectedCount),
  );
  const step4DeleteCount = $derived(
    selectedAction === 'delete' && deletionPreview
      ? deletionPreview.documentCount
      : estimatedDeleteCount,
  );

  let stepLabels = ['Filter', 'Review', 'Action', 'Confirm', 'Execute', 'Results'];

  // Resolved rather than var() references — these are painted to a canvas.
  const bucketColors = $derived({
    included: readToken('--color-chart-1'),
    excluded: readToken('--color-soft'),
  });

  let chartOption = $derived<EChartsOption>({
    tooltip: { trigger: 'axis' },
    xAxis: {
      type: 'category',
      data: data.stats.confidenceDistribution.map((b) => b.label),
      axisLabel: { fontSize: 11 },
    },
    yAxis: {
      type: 'value',
      minInterval: 1,
    },
    series: [
      {
        type: 'bar',
        // Buckets the threshold includes take the first chart series; the rest
        // drop back to the hairline grey. Series 1 rather than the accent —
        // this is data, not an action.
        data: data.stats.confidenceDistribution.map((b) => ({
          value: b.count,
          itemStyle: {
            color: b.min * 100 >= threshold ? bucketColors.included : bucketColors.excluded,
          },
        })),
        barWidth: '60%',
      },
    ],
    grid: { left: 40, right: 20, top: 20, bottom: 40 },
  });

  const chartTableData = $derived({
    caption: 'Confidence distribution by threshold status',
    columns: ['Confidence range', 'Groups', 'Threshold status'],
    rows: data.stats.confidenceDistribution.map((b) => [
      b.label,
      b.count,
      b.min * 100 >= threshold ? 'Included' : 'Excluded',
    ]),
  });

  const canProceedStep1 = $derived(
    matchCount !== null && matchCount > 0 && !isLoadingCount && !matchCountError,
  );
  const pendingExclusionSummary = $derived(
    lastReviewedThreshold !== null && lastReviewedThreshold !== threshold && excludedGroups.size > 0
      ? reconcileExcludedGroupsForThreshold(excludedGroups, threshold)
      : null,
  );
  const canProceedStep4 = $derived(
    confirmChecks.understand &&
      (selectedAction === 'delete'
        ? confirmChecks.irreversible &&
          deletionPreview !== null &&
          !deletionPreviewLoading &&
          !deletionPreviewExpired &&
          !deletionPreviewError
        : confirmedStatusGroupIds !== null),
  );

  // ── Fetch helpers ─────────────────────────────────────────────────────
  async function fetchMatchCount() {
    const generation = ++matchCountGeneration;
    isLoadingCount = true;
    matchCountError = null;
    const result = await fetchWizardMatchCount(fetch, threshold);
    if (generation !== matchCountGeneration) return;
    if (result.ok) {
      matchCount = result.total;
      totalMemberCountAll = result.totalMemberCount;
    } else {
      matchCount = null;
      totalMemberCountAll = null;
      matchCountError = result.error;
    }
    isLoadingCount = false;
  }

  async function fetchGroups() {
    const generation = ++groupsGeneration;
    isLoadingGroups = true;
    groupsError = null;
    const result = await fetchWizardGroups(fetch, {
      thresholdPercent: threshold,
      offset: groupsOffset,
      sortBy,
      sortOrder,
    });
    if (generation !== groupsGeneration) return;
    if (!result.ok) {
      groups = [];
      groupsTotal = 0;
      groupsError = result.error;
      isLoadingGroups = false;
      return;
    }
    groups = result.groups;
    groupsTotal = result.total;
    if (result.totalMemberCount !== null) {
      totalMemberCountAll = result.totalMemberCount;
    }
    isLoadingGroups = false;
    if (viewMode === 'expanded') {
      void fetchMembersForExpandedView();
    }
  }

  async function fetchMembersForExpandedView(targetIds?: string[]) {
    const generation = memberCacheGeneration;
    const targetSet = targetIds ? new Set(targetIds) : null;
    const uncached = groups.filter(
      (g) => !memberCache.has(g.id) && (!targetSet || targetSet.has(g.id)),
    );
    if (uncached.length === 0) return;
    for (const g of uncached) {
      memberErrors.delete(g.id);
    }
    const results = await Promise.all(uncached.map((g) => fetchWizardGroupMembers(fetch, g.id)));
    if (generation !== memberCacheGeneration) return;
    for (const r of results) {
      if (r.ok) {
        memberCache.set(r.id, r.members);
        memberErrors.delete(r.id);
      } else {
        memberCache.delete(r.id);
        memberErrors.set(r.id, r.error);
      }
    }
  }

  function invalidateMemberCache() {
    memberCacheGeneration++;
    memberCache.clear();
    memberErrors.clear();
  }

  // ── Effects ───────────────────────────────────────────────────────────
  $effect(() => {
    if (step === previousStep || !stepHeading) return;
    previousStep = step;
    stepHeading.focus();
  });

  $effect(() => {
    const _t = threshold;
    const timer = setTimeout(() => fetchMatchCount(), 300);
    return () => clearTimeout(timer);
  });

  $effect(() => {
    if (step !== 4 || selectedAction !== 'delete' || !deletionPreview) {
      deletionPreviewExpired = false;
      return;
    }
    const remaining = getDeletionPreviewRemainingMs(deletionPreview.expiresAt);
    if (remaining === null) return;
    if (remaining <= 0) {
      deletionPreviewExpired = true;
      confirmChecks = { understand: false, irreversible: false };
      return;
    }
    deletionPreviewExpired = false;
    if (remaining > MAX_EXPIRY_TIMER_MS) return;
    const timer = setTimeout(() => {
      deletionPreviewExpired = true;
      confirmChecks = { understand: false, irreversible: false };
    }, remaining);
    return () => clearTimeout(timer);
  });

  function clearDeletionPreview() {
    previewController?.abort();
    previewController = null;
    previewGeneration++;
    deletionPreview = null;
    deletionPreviewLoading = false;
    deletionPreviewError = null;
    deletionExecutionError = null;
    deletionPreviewExpired = false;
  }

  async function gatherSelectedGroupIds(signal?: AbortSignal): Promise<string[]> {
    const allGroupIds: string[] = [];
    let offset = 0;
    const limit = 100;
    while (true) {
      const res = await fetch(
        `/api/v1/duplicates?minConfidence=${threshold / 100}&status=pending&limit=${limit}&offset=${offset}&sortBy=${sortBy}&sortOrder=${sortOrder}`,
        { signal },
      );
      if (!res.ok) {
        const json = await res.json().catch(() => null);
        throw new Error(
          extractApiErrorMessage(json, `Failed to fetch group IDs (HTTP ${res.status}).`),
        );
      }
      const json = await res.json();
      const items = json.data ?? [];
      if (items.length === 0) break;
      for (const item of items) {
        if (!excludedGroups.has(item.id)) {
          allGroupIds.push(item.id);
        }
      }
      offset += limit;
      if (offset >= (json.meta?.total ?? 0)) break;
    }
    return allGroupIds;
  }

  function clearStatusSelection() {
    statusSelectionController?.abort();
    statusSelectionController = null;
    confirmedStatusGroupIds = null;
    statusIssue = null;
  }

  async function loadStatusSelection() {
    clearStatusSelection();
    const controller = new AbortController();
    statusSelectionController = controller;
    const reviewedCount = selectedCount;
    try {
      const ids = [...new Set(await gatherSelectedGroupIds(controller.signal))];
      if (controller.signal.aborted) return;
      if (ids.length !== reviewedCount) {
        statusIssue = {
          kind: 'count',
          message: 'The matching group count changed. Review the groups again.',
        };
        return;
      }
      confirmedStatusGroupIds = ids;
    } catch (caught) {
      if (!controller.signal.aborted) {
        statusIssue = {
          kind: 'load',
          message: caught instanceof Error ? caught.message : 'Unable to load the selected groups.',
        };
      }
    }
  }

  async function loadWizardDeletionPreview() {
    previewController?.abort();
    const controller = new AbortController();
    previewController = controller;
    const generation = ++previewGeneration;
    deletionPreviewLoading = true;
    deletionPreview = null;
    deletionPreviewError = null;
    deletionExecutionError = null;
    deletionPreviewExpired = false;
    confirmChecks = { understand: false, irreversible: false };

    try {
      const allGroupIds = await gatherSelectedGroupIds(controller.signal);
      if (generation !== previewGeneration || step !== 4 || selectedAction !== 'delete') return;
      if (allGroupIds.length === 0) {
        deletionPreviewError = 'No pending duplicate groups match the current selection.';
        return;
      }
      const result = await createDeletionPreview(allGroupIds, {
        mergeMetadata,
        signal: controller.signal,
      });
      if (generation !== previewGeneration || step !== 4 || selectedAction !== 'delete') return;
      deletionPreview = result;
      deletionPreviewExpired = isDeletionPreviewExpired(result.expiresAt);
    } catch (caught) {
      if (caught instanceof DOMException && caught.name === 'AbortError') return;
      if (generation === previewGeneration) {
        deletionPreviewError =
          caught instanceof Error
            ? caught.message
            : 'Unable to create the reviewed deletion preview. Try again.';
      }
    } finally {
      if (generation === previewGeneration) {
        deletionPreviewLoading = false;
      }
    }
  }

  // ── Preview modal ────────────────────────────────────────────────────
  function openPreview(group: (typeof groups)[0]) {
    previewGroupId = group.id;
    previewGroupTitle = group.primaryDocumentTitle ?? 'Untitled';
    previewConfidenceScore = group.confidenceScore;
  }

  // ── Step navigation ───────────────────────────────────────────────────
  function handleNext() {
    if (step === 1) {
      trackWizardThresholdSet(threshold, matchCount ?? 0);
      if (lastReviewedThreshold !== null && lastReviewedThreshold !== threshold) {
        const reconciliation = reconcileExcludedGroupsForThreshold(excludedGroups, threshold);
        for (const removedId of reconciliation.removedIds) {
          excludedGroups.delete(removedId);
        }
        exclusionNotice = reconciliation.notice;
      } else {
        exclusionNotice = null;
      }
      lastReviewedThreshold = threshold;
      groupsOffset = 0;
      fetchGroups();
      step = 2;
    } else if (step === 2) {
      step = 3;
    } else if (step === 3) {
      confirmChecks = { understand: false, irreversible: false };
      step = 4;
      if (selectedAction === 'delete') {
        mergeMetadata = false;
        void loadWizardDeletionPreview();
      } else {
        clearDeletionPreview();
        void loadStatusSelection();
      }
    } else if (step === 4) {
      if (!canProceedStep4) return;
      if (selectedAction === 'delete') {
        if (!deletionPreview) return;
        if (isDeletionPreviewExpired(deletionPreview.expiresAt)) {
          deletionPreviewExpired = true;
          confirmChecks = { understand: false, irreversible: false };
          return;
        }
        deletionExecutionError = null;
      }
      step = 5;
      execute();
    }
    trackWizardStepChanged(step);
  }

  function handleBack() {
    if (step <= 1 || step >= 5) return;
    if (step === 4) {
      const needsFreshReview = statusIssue?.kind === 'count';
      clearStatusSelection();
      clearDeletionPreview();
      if (needsFreshReview) {
        exclusionNotice =
          excludedGroups.size > 0
            ? 'Your previous exclusions were cleared. Select the groups again.'
            : null;
        excludedGroups.clear();
        groupsOffset = 0;
        step = 2;
        void fetchGroups();
        trackWizardStepChanged(step);
        return;
      }
    }
    step -= 1;
  }

  // ── Sort ──────────────────────────────────────────────────────────────
  function handleSortChange(value: string) {
    sortBy = value as typeof sortBy;
    groupsOffset = 0;
    fetchGroups();
  }

  function toggleSortOrder() {
    sortOrder = sortOrder === 'desc' ? 'asc' : 'desc';
    groupsOffset = 0;
    fetchGroups();
  }

  // ── Pagination ────────────────────────────────────────────────────────
  function prevPage() {
    groupsOffset = Math.max(0, groupsOffset - 10);
    fetchGroups();
  }

  function nextPage() {
    groupsOffset += 10;
    fetchGroups();
  }

  function toggleGroup(id: string, memberCount: number, confidenceScore: number) {
    if (excludedGroups.has(id)) {
      excludedGroups.delete(id);
    } else {
      excludedGroups.set(id, { memberCount, confidenceScore });
    }
  }

  // ── Execution ─────────────────────────────────────────────────────────
  async function execute() {
    if (readOnly && selectedAction === 'delete') return;
    executionProgress = 0;
    const stopWizardTimer = startTimer('wizard_execution_duration');

    if (selectedAction === 'delete') {
      const frozenPlan = deletionPreview;
      if (!frozenPlan) {
        stopWizardTimer();
        step = 4;
        return;
      }
      if (isDeletionPreviewExpired(frozenPlan.expiresAt)) {
        deletionPreviewExpired = true;
        confirmChecks = { understand: false, irreversible: false };
        stopWizardTimer();
        step = 4;
        return;
      }
      const plannedGroupCount = frozenPlan.groupCount;
      executionMessage = `Processing ${plannedGroupCount} groups...`;
      executionProgress = 0.1;
      try {
        const res = await fetch('/api/v1/batch/delete-non-primary', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ planToken: frozenPlan.planToken, confirm: true }),
        });
        if (res.ok) {
          const json = await res.json();
          const jobId = json.data?.jobId;
          if (jobId) {
            executionStream?.close();
            executionStream = connectJobSSE(jobId, {
              onProgress: (d) => {
                executionProgress = d.progress;
                executionMessage = d.message ?? '';
              },
              onConnectionStateChange: (state) => {
                if (state === 'reconnecting') {
                  executionMessage = 'Connection interrupted, reconnecting...';
                }
              },
              onComplete: (event) => {
                executionStream = null;
                const outcome = resolveDeletionOutcome(event);
                const wizardSummary = resolveWizardDeletionSummary(outcome);
                deletionRun = outcome.deletionRun;
                showRecycleBinSection = outcome.openRecycleBinPrompt;
                executionResult = wizardSummary;
                stopWizardTimer();
                trackWizardExecuted({
                  action: selectedAction,
                  groupCount: plannedGroupCount,
                  success: wizardSummary.success,
                  ...(wizardSummary.success
                    ? {}
                    : { errors: Math.max(1, outcome.counts.errors + outcome.counts.conflicts) }),
                });
                step = 6;
              },
              onDisconnect: () => {
                executionStream = null;
                const outcome = deletionDisconnectedOutcome();
                const wizardSummary = resolveWizardDeletionSummary(outcome);
                deletionRun = outcome.deletionRun;
                showRecycleBinSection = outcome.openRecycleBinPrompt;
                executionResult = wizardSummary;
                stopWizardTimer();
                trackWizardExecuted({
                  action: selectedAction,
                  groupCount: plannedGroupCount,
                  success: false,
                  errors: 1,
                });
                step = 6;
              },
            });
            return;
          }
          executionResult = {
            outcome: 'completed',
            success: true,
            processed: plannedGroupCount,
            errors: [],
          };
          stopWizardTimer();
          trackWizardExecuted({
            action: selectedAction,
            groupCount: plannedGroupCount,
            success: true,
          });
          step = 6;
          return;
        }
        const body = await res.json().catch(() => null);
        if (res.status === 409) {
          if (isRetryableJobConflict(res.status, body?.error)) {
            deletionExecutionError = formatRetryableJobConflictMessage(body?.error?.message);
            stopWizardTimer();
            step = 4;
            return;
          }
          deletionPreview = null;
          deletionPreviewExpired = false;
          deletionExecutionError = null;
          confirmChecks = { understand: false, irreversible: false };
          deletionPreviewError = formatPlanConflictMessage(res.status, body?.error?.message);
          stopWizardTimer();
          step = 4;
          return;
        }
        executionResult = {
          outcome: 'failed',
          success: false,
          processed: 0,
          errors: [body?.error?.message ?? 'Request failed'],
        };
        stopWizardTimer();
        trackWizardExecuted({
          action: selectedAction,
          groupCount: plannedGroupCount,
          success: false,
          errors: 1,
        });
        step = 6;
        return;
      } catch {
        executionResult = {
          outcome: 'failed',
          success: false,
          processed: 0,
          errors: ['Request failed'],
        };
        stopWizardTimer();
        trackWizardExecuted({
          action: selectedAction,
          groupCount: plannedGroupCount,
          success: false,
          errors: 1,
        });
        step = 6;
        return;
      }
    }

    const allGroupIds = confirmedStatusGroupIds;
    if (!allGroupIds) {
      stopWizardTimer();
      step = 4;
      return;
    }

    statusIssue = null;
    executionMessage = `Processing ${allGroupIds.length} groups...`;
    executionProgress = 0.1;

    let processed = 0;
    try {
      for (let start = 0; start < allGroupIds.length; start += 10_000) {
        const groupIds = allGroupIds.slice(start, start + 10_000);
        const res = await fetch('/api/v1/batch/status', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ groupIds, status: selectedAction }),
        });
        const body = await res.json().catch(() => null);
        if (!res.ok) {
          const message = extractApiErrorMessage(body, `Request failed (HTTP ${res.status}).`);
          if (isRetryableJobConflict(res.status, body?.error)) {
            const retryMessage = `${message} Wait for the other operation to finish, then try again.`;
            if (processed === 0) {
              statusIssue = { kind: 'conflict', message: retryMessage };
              stopWizardTimer();
              step = 4;
              return;
            }
            throw new Error(retryMessage);
          }
          throw new Error(message);
        }
        const updated = body?.data?.updated;
        if (
          typeof updated !== 'number' ||
          !Number.isInteger(updated) ||
          updated < 0 ||
          updated > groupIds.length
        ) {
          throw new Error('The server did not report a valid updated group count.');
        }
        processed += updated;
        executionProgress = (start + groupIds.length) / allGroupIds.length;
        executionMessage = `${processed} groups processed...`;
      }
      const feedback = resolveBatchStatusFeedback(processed, allGroupIds.length);
      executionResult = {
        outcome: 'completed',
        success: feedback.type === 'success',
        tone: feedback.type,
        ...(feedback.type === 'warning' ? { summary: feedback.message } : {}),
        processed,
        errors: [],
      };
    } catch (caught) {
      executionResult = {
        outcome: 'failed',
        success: false,
        processed,
        errors: [
          caught instanceof Error ? caught.message : 'Request failed.',
          `${processed} groups processed before the request failed. No further groups were submitted.`,
        ],
      };
    }

    stopWizardTimer();
    trackWizardExecuted({
      action: selectedAction,
      groupCount: allGroupIds.length,
      success: executionResult?.success ?? false,
      errors: executionResult?.errors?.length ?? 0,
    });
    step = 6;
  }

  // ── Reset ─────────────────────────────────────────────────────────────
  function resetWizard() {
    executionStream?.close();
    executionStream = null;
    clearDeletionPreview();
    clearStatusSelection();
    const alreadyAtDefaultThreshold = threshold === 95;
    step = 1;
    threshold = 95;
    lastReviewedThreshold = null;
    matchCount = null;
    totalMemberCountAll = null;
    isLoadingCount = true;
    matchCountError = null;
    groups = [];
    groupsTotal = 0;
    groupsOffset = 0;
    sortBy = 'confidence';
    sortOrder = 'desc';
    excludedGroups.clear();
    exclusionNotice = null;
    isLoadingGroups = false;
    groupsError = null;
    viewMode = 'condensed';
    invalidateMemberCache();
    previewGroupId = null;
    selectedAction = 'false_positive';
    mergeMetadata = false;
    confirmChecks = { understand: false, irreversible: false };
    executionProgress = 0;
    executionMessage = '';
    executionResult = null;
    deletionRun = null;
    showRecycleBinSection = false;
    if (alreadyAtDefaultThreshold) {
      void fetchMatchCount();
    }
  }
</script>

<svelte:head>
  <title>Bulk Operations Wizard - Paperless NGX Dedupe</title>
</svelte:head>

<div class="space-y-6">
  <!-- Breadcrumb -->
  <div class="space-y-2">
    <nav aria-label="Breadcrumb" class="text-sm">
      <a href="/duplicates" class="text-accent hover:text-accent-hover underline">Duplicates</a>
    </nav>
    <h1 class="text-ink text-2xl font-bold tracking-tight">Bulk Operations Wizard</h1>
  </div>

  <!-- Step Indicator -->
  <div class="flex items-center gap-2">
    {#each stepLabels as label, i (i)}
      {const stepNum = $derived(i + 1)}
      {const isCompleted = $derived(step > stepNum)}
      {const isCurrent = $derived(step === stepNum)}
      {#if i > 0}
        <div class="h-px flex-1 {isCompleted ? 'bg-success' : 'bg-border'}"></div>
      {/if}
      <div class="flex items-center gap-2" aria-current={isCurrent ? 'step' : undefined}>
        <div
          class="flex h-6 w-6 items-center justify-center rounded-sm font-mono text-xs font-semibold tabular-nums
            {isCurrent
            ? 'bg-accent text-on-accent'
            : isCompleted
              ? 'bg-success text-on-accent'
              : 'border-border text-muted border'}"
        >
          {#if isCompleted}
            &#10003;
          {:else}
            {stepNum}
          {/if}
        </div>
        <span
          class="hidden text-sm sm:inline {isCurrent
            ? 'text-ink font-semibold'
            : isCompleted
              ? 'text-ink-light font-medium'
              : 'text-muted'}"
        >
          {label}
        </span>
      </div>
    {/each}
  </div>

  <!-- Step Content -->
  <div class="panel">
    <!-- Step 1: Filter -->
    {#if step === 1}
      <h2 bind:this={stepHeading} tabindex="-1" class="text-ink text-lg font-semibold">
        Set Confidence Threshold
      </h2>

      <div class="mt-6 space-y-6">
        <div>
          <div class="flex items-center justify-between">
            <label for="threshold-range" class="text-ink text-sm font-medium">
              Minimum Confidence
            </label>
            <span class="text-ink font-mono text-lg font-semibold tabular-nums">{threshold}%</span>
          </div>
          <!-- Native: a range slider, which none of the form primitives cover. -->
          <input
            disabled={keeperBusy}
            id="threshold-range"
            type="range"
            min="50"
            max="100"
            step="1"
            bind:value={threshold}
            class="accent-accent mt-2 w-full"
          />
          <div class="text-muted mt-1 flex justify-between font-mono text-xs">
            <span>50%</span>
            <span>100%</span>
          </div>
        </div>

        <KeeperSelection
          bind:busy={keeperBusy}
          minConfidence={threshold / 100}
          onApplied={() => {
            invalidateMemberCache();
            groups = [];
            void fetchMatchCount();
          }}
        />

        <EChart
          option={chartOption}
          height="250px"
          ariaLabel={`Confidence distribution bar chart at ${threshold}% minimum threshold`}
          tableData={chartTableData}
        />

        <div class="text-muted text-sm">
          {#if isLoadingCount}
            Loading matching groups...
          {:else if matchCountError}
            <div
              role="alert"
              class="border-ember bg-ember-light text-ember flex items-center justify-between gap-3 border px-3 py-2 text-sm"
            >
              <span>{matchCountError}</span>
              <Button variant="outline" size="sm" onclick={() => fetchMatchCount()}>Retry</Button>
            </div>
          {:else if matchCount !== null}
            <span class="text-ink font-mono font-semibold tabular-nums">{matchCount}</span>
            <span>pending groups match this threshold</span>
          {/if}
        </div>
        {#if pendingExclusionSummary?.pendingHint}
          <p role="status" class="text-muted text-sm">
            {pendingExclusionSummary.pendingHint}
          </p>
        {/if}
      </div>

      <div class="mt-8 flex justify-end">
        <Button onclick={handleNext} disabled={!canProceedStep1 || keeperBusy}>Next</Button>
      </div>

      <!-- Step 2: Review Groups -->
    {:else if step === 2}
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h2 bind:this={stepHeading} tabindex="-1" class="text-ink text-lg font-semibold">
          Review Matching Groups
        </h2>
        <div class="flex items-center gap-2">
          <!-- Sort controls -->
          <Select
            ariaLabel="Sort matching groups"
            onchange={handleSortChange}
            value={sortBy}
            options={[
              { value: 'confidence', label: 'Confidence' },
              { value: 'created_at', label: 'Created' },
              { value: 'member_count', label: 'Members' },
            ]}
          />
          <Button
            variant="outline"
            size="sm"
            icon={sortOrder === 'desc' ? ArrowDownIcon : ArrowUpIcon}
            onclick={toggleSortOrder}
            title="Toggle sort order"
          />
          <!-- View mode toggle. The two buttons are segments of one bordered control with a
               hairline divider and a selected fill, which no Button variant expresses, so they
               stay native. -->
          <div class="border-border flex h-[26px] items-stretch border">
            <button
              onclick={() => (viewMode = 'condensed')}
              class="border-border inline-flex items-center border-r px-2 {viewMode === 'condensed'
                ? 'bg-selected text-ink'
                : 'text-muted hover:bg-canvas-deep'}"
              title="Condensed view"
            >
              <ListIcon class="h-3.5 w-3.5" />
            </button>
            <button
              onclick={() => {
                viewMode = 'expanded';
                fetchMembersForExpandedView();
              }}
              class="inline-flex items-center px-2 {viewMode === 'expanded'
                ? 'bg-selected text-ink'
                : 'text-muted hover:bg-canvas-deep'}"
              title="Expanded view"
            >
              <GridFourIcon class="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </div>

      <div class="mt-4 flex flex-wrap items-center justify-between gap-2">
        <div class="text-muted text-sm">
          Selected: <span class="text-ink font-mono font-semibold tabular-nums">
            {selectedCount}
          </span>
          of <span class="font-mono tabular-nums">{groupsTotal}</span>
        </div>
        <ConfidenceLegend />
      </div>

      {#if exclusionNotice}
        <div
          role="status"
          class="border-soft bg-canvas text-ink-light mt-3 flex items-center justify-between gap-3 border px-3 py-2 text-sm"
        >
          <span>{exclusionNotice}</span>
          <button
            type="button"
            onclick={() => (exclusionNotice = null)}
            class="text-muted hover:text-ink shrink-0 text-xs underline"
          >
            Dismiss
          </button>
        </div>
      {/if}

      {#if isLoadingGroups}
        <div class="text-muted mt-6 text-sm">Loading groups...</div>
      {:else if groupsError}
        <div
          role="alert"
          class="border-ember bg-ember-light text-ember mt-4 flex items-center justify-between gap-3 border px-3 py-2 text-sm"
        >
          <span>{groupsError}</span>
          <Button variant="outline" size="sm" onclick={() => fetchGroups()}>Retry</Button>
        </div>
      {:else if viewMode === 'condensed'}
        <!-- Condensed view -->
        <div class="mt-4 space-y-2">
          {#each groups as group (group.id)}
            <div class="border-soft bg-surface flex items-center gap-3 border px-3 py-2 sm:px-4">
              <Checkbox
                ariaLabel={`Include ${group.primaryDocumentTitle ?? 'untitled group'}`}
                checked={!excludedGroups.has(group.id)}
                onchange={() => toggleGroup(group.id, group.memberCount, group.confidenceScore)}
              />
              <ThumbnailPreview
                src={group.primaryThumbnailUrl}
                alt={group.primaryDocumentTitle ?? 'Untitled'}
              />
              <span class="text-ink flex-1 truncate text-sm">
                {group.primaryDocumentTitle ?? 'Untitled'}
              </span>
              <a
                href="/duplicates/{group.id}"
                target="_blank"
                rel="noopener noreferrer"
                class="text-muted hover:text-accent shrink-0"
                title="Open full detail"
              >
                <ArrowSquareOutIcon class="h-4 w-4" />
              </a>
              <!-- Native: a bare icon-only control, with no border, fill or padding, inside a row.
                   Button has no icon-only variant to express it. -->
              <button
                onclick={() => openPreview(group)}
                class="text-muted hover:text-accent shrink-0"
                title="Quick preview"
              >
                <EyeIcon class="h-4 w-4" />
              </button>
              <RichTooltip position="left">
                {#snippet children({ describedBy, onTriggerClick, onTriggerKeyDown })}
                  <button
                    type="button"
                    class="inline-flex cursor-help items-center rounded-sm"
                    aria-describedby={describedBy}
                    onclick={onTriggerClick}
                    onkeydown={onTriggerKeyDown}
                  >
                    <ConfidenceBadge score={group.confidenceScore} />
                  </button>
                {/snippet}
                {#snippet content()}
                  <ConfidenceTooltipContent
                    jaccardSimilarity={group.jaccardSimilarity}
                    fuzzyTextRatio={group.fuzzyTextRatio}
                    discriminativeScore={group.discriminativeScore}
                  />
                {/snippet}
              </RichTooltip>
              <span class="text-muted font-mono text-xs tabular-nums">
                <span class="hidden sm:inline">{group.memberCount} </span>docs
              </span>
            </div>
          {/each}
        </div>
      {:else}
        <!-- Expanded view -->
        <div class="mt-4 space-y-4">
          {#each groups as group (group.id)}
            <WizardGroupCard
              {group}
              excluded={excludedGroups.has(group.id)}
              paperlessUrl={data.paperlessUrl}
              members={memberCache.get(group.id) ?? null}
              memberError={memberErrors.get(group.id) ?? null}
              onretry={() => fetchMembersForExpandedView([group.id])}
              ontoggle={() => toggleGroup(group.id, group.memberCount, group.confidenceScore)}
              onpreview={() => openPreview(group)}
            />
          {/each}
        </div>
      {/if}

      {#if groupsTotal > 10}
        <div class="mt-4 flex items-center justify-between">
          <span class="text-muted font-mono text-xs tabular-nums">
            Showing {groupsOffset + 1}-{Math.min(groupsOffset + 10, groupsTotal)} of {groupsTotal}
          </span>
          <div class="flex gap-2">
            <Button variant="outline" size="sm" onclick={prevPage} disabled={groupsOffset === 0}>
              Previous
            </Button>
            <Button
              variant="outline"
              size="sm"
              onclick={nextPage}
              disabled={groupsOffset + 10 >= groupsTotal}
            >
              Next
            </Button>
          </div>
        </div>
      {/if}

      <div class="mt-8 flex justify-between">
        <Button variant="outline" onclick={handleBack}>Back</Button>
        <Button
          onclick={handleNext}
          disabled={selectedCount === 0 || isLoadingGroups || Boolean(groupsError)}
        >
          Next
        </Button>
      </div>

      <!-- Step 3: Select Action -->
    {:else if step === 3}
      <h2 bind:this={stepHeading} tabindex="-1" class="text-ink text-lg font-semibold">
        Choose Action
      </h2>

      <div class="mt-6 space-y-3">
        <button
          onclick={() => (selectedAction = 'false_positive')}
          aria-pressed={selectedAction === 'false_positive'}
          class="w-full border px-4 py-3 text-left {selectedAction === 'false_positive'
            ? 'border-accent bg-selected shadow-[inset_2px_0_0_var(--color-accent)]'
            : 'border-soft hover:border-border-hover hover:bg-canvas-deep'}"
        >
          <div class="flex items-center gap-3">
            <XCircleIcon class="text-muted h-5 w-5 shrink-0" />
            <div>
              <div class="text-ink font-medium">Dismiss All</div>
              <div class="text-muted text-sm">
                Mark matching groups as false positives (not actually duplicates)
              </div>
            </div>
          </div>
        </button>

        <button
          onclick={() => (selectedAction = 'ignored')}
          aria-pressed={selectedAction === 'ignored'}
          class="w-full border px-4 py-3 text-left {selectedAction === 'ignored'
            ? 'border-accent bg-selected shadow-[inset_2px_0_0_var(--color-accent)]'
            : 'border-soft hover:border-border-hover hover:bg-canvas-deep'}"
        >
          <div class="flex items-center gap-3">
            <EyeIcon class="text-muted h-5 w-5 shrink-0" />
            <div>
              <div class="text-ink font-medium">Ignore All</div>
              <div class="text-muted text-sm">
                Real duplicates, but keep all copies without making changes
              </div>
            </div>
          </div>
        </button>

        <button
          onclick={() => (selectedAction = 'delete')}
          aria-pressed={selectedAction === 'delete'}
          disabled={readOnly}
          title={readOnly ? 'Paperless is read-only' : undefined}
          class="disabled:border-border disabled:text-disabled w-full border px-4 py-3 text-left disabled:cursor-not-allowed {selectedAction ===
          'delete'
            ? 'border-ember bg-ember-light'
            : 'border-soft hover:border-ember hover:bg-canvas-deep'}"
        >
          <div class="flex items-center gap-3">
            <TrashIcon class="text-ember h-5 w-5 shrink-0" />
            <div>
              <div class="text-ink font-medium">Delete Non-Primary Documents</div>
              <div class="text-ember text-sm">
                Delete non-primary documents from Paperless-NGX. Documents are moved to the recycle
                bin.
              </div>
            </div>
          </div>
        </button>
      </div>

      <div class="mt-8 flex justify-between">
        <Button variant="outline" onclick={handleBack}>Back</Button>
        <Button onclick={handleNext}>Next</Button>
      </div>

      <!-- Step 4: Confirm -->
    {:else if step === 4}
      <h2 bind:this={stepHeading} tabindex="-1" class="text-ink text-lg font-semibold">
        Confirm Action
      </h2>

      <div class="mt-6 space-y-4">
        <div class="border-soft bg-canvas border px-4 py-3">
          <dl class="space-y-2 text-sm">
            <div class="flex justify-between">
              <dt class="text-muted">Action</dt>
              <dd class="text-ink font-medium">
                {selectedAction === 'false_positive'
                  ? 'Dismiss as False Positives'
                  : selectedAction === 'ignored'
                    ? 'Ignore All (Keep Copies)'
                    : 'Delete Non-Primary Documents'}
              </dd>
            </div>
            <div class="flex justify-between">
              <dt class="text-muted">Affected groups</dt>
              <dd class="text-ink font-mono font-medium tabular-nums">{step4GroupCount}</dd>
            </div>
            <div class="flex justify-between">
              <dt class="text-muted">
                {selectedAction === 'delete' ? 'Documents to delete' : 'Estimated documents'}
              </dt>
              <dd class="text-ink font-medium">
                {#if selectedAction === 'delete'}
                  {#if deletionPreview}
                    {deletionPreview.documentCount} non-primary
                  {:else if step4DeleteCount !== null}
                    ~{step4DeleteCount} non-primary
                  {:else}
                    —
                  {/if}
                {:else if selectedMemberCount !== null}
                  {selectedMemberCount}
                {:else}
                  —
                {/if}
              </dd>
            </div>
            <div class="flex justify-between">
              <dt class="text-muted">Confidence threshold</dt>
              <dd class="text-ink font-mono font-medium tabular-nums">{threshold}%+</dd>
            </div>
          </dl>
        </div>

        {#if selectedAction === 'delete'}
          <div class="border-ember bg-ember-light text-ember border px-4 py-3 text-sm">
            Non-primary documents from each group will be moved to the Paperless-NGX recycle bin.
            You can restore them or empty the recycle bin after the operation completes.
          </div>

          <Checkbox
            checked={mergeMetadata}
            disabled={deletionPreviewLoading}
            label="Copy missing tags and metadata to the kept document"
            onchange={(checked) => {
              mergeMetadata = checked;
              void loadWizardDeletionPreview();
            }}
          />

          <section aria-label="Reviewed deletion plan" class="space-y-3">
            <h3 class="text-ink text-sm font-semibold">Review documents to delete</h3>
            {#if deletionExecutionError}
              <div
                role="alert"
                class="border-warn bg-warn-light text-warn border px-3 py-2 text-sm"
              >
                {deletionExecutionError}
              </div>
            {/if}
            {#if deletionPreviewLoading && !deletionPreview}
              <p role="status" class="text-muted text-sm">Preparing exact deletion preview…</p>
            {:else if deletionPreviewError}
              <div
                role="alert"
                class="border-ember bg-ember-light text-ember border px-3 py-2 text-sm"
              >
                {deletionPreviewError}
              </div>
              <Button
                variant="outline"
                onclick={() => loadWizardDeletionPreview()}
                disabled={deletionPreviewLoading}
              >
                Refresh preview
              </Button>
            {:else if deletionPreview}
              <DeletionPlanList
                preview={deletionPreview}
                expired={deletionPreviewExpired}
                disabled={deletionPreviewLoading}
                onrefresh={() => loadWizardDeletionPreview()}
              />
            {/if}
          </section>
        {:else if statusIssue}
          <div role="alert" class="border-warn bg-warn-light text-warn border px-3 py-2 text-sm">
            {statusIssue.message}
          </div>
          {#if statusIssue.kind === 'load'}
            <Button variant="outline" onclick={() => loadStatusSelection()}>Retry selection</Button>
          {/if}
        {:else if !confirmedStatusGroupIds}
          <p role="status" class="text-muted text-sm">Preparing group selection…</p>
        {/if}

        <div class="space-y-3">
          <Checkbox
            bind:checked={confirmChecks.understand}
            disabled={selectedAction === 'delete'
              ? deletionPreviewLoading || !deletionPreview || deletionPreviewExpired
              : !confirmedStatusGroupIds}
            label="I understand this action affects {step4GroupCount} groups"
          />

          {#if selectedAction === 'delete'}
            <Checkbox
              bind:checked={confirmChecks.irreversible}
              disabled={deletionPreviewLoading || !deletionPreview || deletionPreviewExpired}
              label="I understand deleted documents will be moved to the Paperless-NGX recycle bin"
            />
          {/if}
        </div>
      </div>

      <div class="mt-8 flex justify-between">
        <Button variant="outline" onclick={handleBack}>
          {statusIssue?.kind === 'count' ? 'Review groups again' : 'Back'}
        </Button>
        <Button
          variant={selectedAction === 'delete' ? 'destructive' : 'primary'}
          onclick={handleNext}
          disabled={!canProceedStep4 || (readOnly && selectedAction === 'delete')}
          title={readOnly && selectedAction === 'delete' ? 'Paperless is read-only' : undefined}
        >
          Execute
        </Button>
      </div>

      <!-- Step 5: Execute -->
    {:else if step === 5}
      <h2 bind:this={stepHeading} tabindex="-1" class="text-ink text-lg font-semibold">
        Executing...
      </h2>

      <div class="mt-6">
        <ProgressBar
          progress={executionProgress}
          message={executionMessage}
          ariaLabel="Bulk operation progress"
        />
      </div>

      <!-- Step 6: Results -->
    {:else if step === 6}
      {#if executionResult?.outcome === 'completed' && executionResult.tone !== 'warning'}
        <div class="flex flex-col items-center text-center">
          <CheckCircleIcon class="text-success h-6 w-6" />
          <h2 bind:this={stepHeading} tabindex="-1" class="text-success mt-2 text-lg font-semibold">
            {executionResult.heading ?? 'Operation Complete'}
          </h2>
          <div
            role="status"
            class="border-success bg-success-light text-success mt-4 border px-4 py-3 text-sm"
          >
            {#if executionResult.summary}
              <p>{executionResult.summary}</p>
            {:else}
              <span class="font-mono font-semibold tabular-nums">{executionResult.processed}</span>
              <span>groups processed successfully.</span>
            {/if}
          </div>
        </div>

        {#if showRecycleBinSection && selectedAction === 'delete'}
          <RecycleBinPrompt {deletionRun} />
        {/if}
      {:else if executionResult?.outcome === 'completed'}
        <div class="flex flex-col items-center text-center">
          <WarningCircleIcon class="text-warn h-6 w-6" />
          <h2 bind:this={stepHeading} tabindex="-1" class="text-warn mt-2 text-lg font-semibold">
            {executionResult.heading ?? 'Completed with Warnings'}
          </h2>
          <div
            role="status"
            class="border-warn bg-warn-light text-warn mt-4 border px-4 py-3 text-sm"
          >
            <p>{executionResult.summary}</p>
          </div>
        </div>

        {#if showRecycleBinSection && selectedAction === 'delete'}
          <RecycleBinPrompt {deletionRun} />
        {/if}
      {:else if executionResult?.outcome === 'disconnected'}
        <div class="flex flex-col items-center text-center">
          <WarningCircleIcon class="text-warn h-6 w-6" />
          <h2 bind:this={stepHeading} tabindex="-1" class="text-warn mt-2 text-lg font-semibold">
            Connection Lost
          </h2>
          <div
            role="status"
            class="border-warn bg-warn-light text-warn mt-4 border px-4 py-3 text-sm"
          >
            {#each executionResult.errors as message, i (i)}
              <p>{message}</p>
            {/each}
          </div>
        </div>
      {:else if executionResult?.outcome === 'cancelled'}
        <div class="flex flex-col items-center text-center">
          <WarningCircleIcon class="text-warn h-6 w-6" />
          <h2 bind:this={stepHeading} tabindex="-1" class="text-warn mt-2 text-lg font-semibold">
            Operation Cancelled
          </h2>
          <div
            role="status"
            class="border-warn bg-warn-light text-warn mt-4 border px-4 py-3 text-sm"
          >
            {#each executionResult.errors as message, i (i)}
              <p>{message}</p>
            {/each}
          </div>
          {#if deletionRun && selectedAction === 'delete'}
            <div class="mt-4">
              <UndoDeletion run={deletionRun} />
            </div>
          {/if}
        </div>
      {:else}
        <div class="flex flex-col items-center text-center">
          <XCircleIcon class="text-ember h-6 w-6" />
          <h2 bind:this={stepHeading} tabindex="-1" class="text-ember mt-2 text-lg font-semibold">
            Operation Failed
          </h2>
          <div
            role="alert"
            class="border-ember bg-ember-light text-ember mt-4 border px-4 py-3 text-sm"
          >
            {#each executionResult?.errors ?? ['Unknown error'] as error, i (i)}
              <p>{error}</p>
            {/each}
          </div>
          {#if deletionRun && selectedAction === 'delete'}
            <div class="mt-4">
              <UndoDeletion run={deletionRun} />
            </div>
          {/if}
        </div>
      {/if}

      <div class="mt-8 flex gap-3">
        <Button variant="outline" onclick={() => goto('/duplicates')}>Back to Duplicates</Button>
        <Button onclick={resetWizard}>Run Another Batch</Button>
      </div>
    {/if}
  </div>
</div>

<!-- Group Preview Modal -->
{#if previewGroupId}
  <GroupPreviewModal
    open={previewGroupId !== null}
    groupId={previewGroupId}
    groupTitle={previewGroupTitle}
    confidenceScore={previewConfidenceScore}
    paperlessUrl={data.paperlessUrl}
    onclose={() => {
      previewGroupId = null;
    }}
  />
{/if}
