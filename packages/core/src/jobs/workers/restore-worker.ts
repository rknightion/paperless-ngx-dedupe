import { runWorkerTask } from '../worker-entry.js';
import { PaperlessClient, toPaperlessConfig, parseConfig } from '../../index.js';
import { restoreDeletionRun } from '../../review/restore.js';

function formatRestoreProgressMessage(result: {
  restored: number;
  alreadyRestored: number;
  notRestorable: number;
}): string {
  if (result.restored === 0) {
    if (result.alreadyRestored > 0 && result.notRestorable === 0) {
      return `${result.alreadyRestored} already restored`;
    }
    if (result.alreadyRestored > 0) {
      return `${result.alreadyRestored} already restored; ${result.notRestorable} no longer in the recycle bin`;
    }
    return `Nothing to restore: ${result.notRestorable} no longer in the recycle bin`;
  }
  const parts = [`Restored ${result.restored}`];
  if (result.alreadyRestored > 0) {
    parts.push(`${result.alreadyRestored} already restored`);
  }
  parts.push(`${result.notRestorable} no longer in the recycle bin`);
  return parts.join('; ');
}

runWorkerTask(async (ctx, onProgress) => {
  const taskData = ctx.taskData as { planId?: unknown } | undefined;
  if (!taskData || typeof taskData.planId !== 'string' || taskData.planId.length === 0) {
    throw new Error('Restore worker requires a completed deletion plan');
  }
  const config = parseConfig(process.env as Record<string, string | undefined>);
  const client = new PaperlessClient({ ...toPaperlessConfig(config), timeout: 120_000 });
  const result = await restoreDeletionRun({ db: ctx.db, client }, taskData.planId, {
    leaseOwnerId: ctx.jobId,
    onProgress,
  });
  await onProgress(1, formatRestoreProgressMessage(result));
  return result;
});
