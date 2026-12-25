<script lang="ts">
  import { type Snippet } from 'svelte';
  import { createTooltipState, type TooltipTriggerProps } from './tooltip-state.svelte';

  interface Props {
    position?: 'top' | 'bottom' | 'left' | 'right';
    panelClass?: string;
    children: Snippet<[TooltipTriggerProps]>;
    content: Snippet;
  }

  let { position = 'bottom', panelClass = 'w-72 px-3 py-2.5', children, content }: Props = $props();

  const tooltip = createTooltipState();
  const tooltipId = $props.id();

  $effect(() => () => tooltip.cleanup());

  const bridgePositionClasses: Record<'top' | 'bottom' | 'left' | 'right', string> = {
    top: 'bottom-full left-1/2 -translate-x-1/2 pb-2',
    bottom: 'top-full left-1/2 -translate-x-1/2 pt-2',
    right: 'top-1/2 left-full -translate-y-1/2 pl-2',
    left: 'top-1/2 right-full -translate-y-1/2 pr-2',
  };
</script>

<svelte:window onkeydown={tooltip.onWindowKeyDown} />

<span
  class="relative inline-flex"
  role="group"
  onmouseenter={tooltip.onMouseEnter}
  onmouseleave={tooltip.onMouseLeave}
  onfocusin={tooltip.onFocusIn}
  onfocusout={tooltip.onFocusOut}
>
  {@render children({
    describedBy: tooltip.visible ? tooltipId : undefined,
    visible: tooltip.visible,
    onTriggerClick: tooltip.onTriggerClick,
    onTriggerKeyDown: tooltip.onTriggerKeyDown,
  })}
  {#if tooltip.visible}
    <div class="absolute z-50 {bridgePositionClasses[position]}">
      <!-- Raised surface with a hairline. The two inverse tokens are re-pointed
           locally so content written for the old inverse tooltip stays legible. -->
      <div
        id={tooltipId}
        role="tooltip"
        class="rounded-overlay border-border-hover bg-surface-raised text-ink border text-sm leading-relaxed shadow-md {panelClass}"
        style="--color-inverse: var(--color-surface-raised); --color-on-inverse: var(--color-ink); animation: scale-in var(--duration-base) var(--ease-standard);"
      >
        {@render content()}
      </div>
    </div>
  {/if}
</span>
