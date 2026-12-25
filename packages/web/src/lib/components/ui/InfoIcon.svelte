<script lang="ts">
  import InfoGlyph from 'phosphor-svelte/lib/InfoIcon';
  import Tooltip from './Tooltip.svelte';

  interface Props {
    text: string;
    position?: 'top' | 'bottom' | 'left' | 'right';
    label?: string;
  }

  let { text, position = 'top', label = 'More information' }: Props = $props();
</script>

<Tooltip {text} {position}>
  {#snippet children({ describedBy, onTriggerClick, onTriggerKeyDown })}
    <button
      type="button"
      class="text-muted hover:text-accent inline-flex shrink-0 cursor-help items-center justify-center rounded-sm p-0.5 transition-colors"
      aria-label={label}
      aria-describedby={describedBy}
      onclick={onTriggerClick}
      onkeydown={onTriggerKeyDown}
    >
      <InfoGlyph size={13} aria-hidden="true" />
    </button>
  {/snippet}
</Tooltip>
