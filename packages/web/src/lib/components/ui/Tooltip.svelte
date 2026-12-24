<script lang="ts">
  import { type Snippet } from 'svelte';
  import RichTooltip from './RichTooltip.svelte';
  import { type TooltipTriggerProps } from './tooltip-state.svelte';

  interface Props {
    text: string;
    position?: 'top' | 'bottom' | 'left' | 'right';
    children: Snippet<[TooltipTriggerProps]>;
  }

  let { text, position = 'top', children }: Props = $props();
</script>

<RichTooltip {position} panelClass="w-64 px-3 py-2" {children}>
  {#snippet content()}
    {text}
  {/snippet}
</RichTooltip>
