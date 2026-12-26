<script lang="ts">
  import { type ActivityJob, type ActivityJobStatus } from '$lib/activity/types';

  let { jobs }: { jobs: ActivityJob[] } = $props();
  let announcement = $state<{ text: string } | null>(null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastAnnouncementAt = 0;
  let previousStatuses = new Map<string, ActivityJobStatus>();
  const pending: string[] = [];

  function announce(message: string): void {
    pending.push(message);
    if (timer !== undefined) return;
    const delay = Math.max(0, 2_000 - (Date.now() - lastAnnouncementAt));
    timer = setTimeout(() => {
      announcement = { text: pending.splice(0).join(' ') };
      lastAnnouncementAt = Date.now();
      timer = undefined;
    }, delay);
  }

  $effect(() => {
    for (const { id, status, type } of jobs) {
      if (
        previousStatuses.get(id) !== status &&
        (status === 'completed' ||
          status === 'failed' ||
          status === 'cancelled' ||
          status === 'paused')
      ) {
        announce(`${type.replaceAll('_', ' ')} ${status}.`);
      }
    }
    previousStatuses = new Map(jobs.map(({ id, status }) => [id, status]));
  });

  $effect(() => {
    return () => {
      if (timer) clearTimeout(timer);
    };
  });
</script>

<p class="sr-only" aria-live="polite" aria-atomic="true">
  {#if announcement}
    {#key announcement}<span>{announcement.text}</span>{/key}
  {/if}
</p>
