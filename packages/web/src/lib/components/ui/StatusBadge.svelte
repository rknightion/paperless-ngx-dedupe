<script lang="ts">
  interface Props {
    status: string;
  }

  let { status }: Props = $props();

  /**
   * A status word: a shape, the word and a colour. Colour is the third
   * carrier, never the first. The shape is drawn by CSS with empty alt text, so
   * the DOM text stays the status as stored.
   * Static class strings so Tailwind sees every variant.
   */
  const STATUS: Record<string, { shape: string; text: string }> = {
    pending: { shape: '◇', text: 'bg-status-queued-bg text-status-queued' },
    running: { shape: '▸', text: 'bg-status-running-bg text-status-running' },
    paused: { shape: '◆', text: 'bg-warn-light text-warn' },
    completed: { shape: '■', text: 'bg-success-light text-success' },
    failed: { shape: '●', text: 'bg-ember-light text-ember' },
    cancelled: { shape: '○', text: 'bg-status-info-bg text-status-info' },
    false_positive: { shape: '○', text: 'bg-status-info-bg text-status-info' },
    ignored: { shape: '○', text: 'bg-status-info-bg text-status-info' },
    deleted: { shape: '■', text: 'bg-success-light text-success' },
  };

  const displayLabels: Record<string, string> = {
    false_positive: 'False Positive',
  };

  const meta = $derived(
    STATUS[status] ?? { shape: '○', text: 'bg-status-info-bg text-status-info' },
  );
</script>

<span
  data-shape={meta.shape}
  class="status-word inline-flex items-baseline gap-1 rounded-sm px-2 py-0.5 before:content-[attr(data-shape)_/_''] {meta.text}"
>
  <span class="first-letter:uppercase">{displayLabels[status] ?? status}</span>
</span>
