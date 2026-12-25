<script lang="ts">
  import FileTextIcon from 'phosphor-svelte/lib/FileTextIcon';
  import { createTooltipState } from '../ui/tooltip-state.svelte';

  interface Props {
    src?: string | null;
    alt: string;
    size?: 'sm' | 'md';
  }

  let { src, alt, size = 'sm' }: Props = $props();

  let hasError = $state(false);
  let triggerEl: HTMLButtonElement | undefined = $state();
  let placeBelow = $state(false);

  const tooltip = createTooltipState();
  const previewId = $props.id();

  const dimensions = $derived(
    size === 'sm' ? { width: 40, height: 56 } : { width: 64, height: 90 },
  );

  $effect(() => {
    void src;
    hasError = false;
  });

  $effect(() => () => tooltip.cleanup());

  function updatePlacement(): void {
    if (!triggerEl) return;
    const rect = triggerEl.getBoundingClientRect();
    const spaceAbove = rect.top;
    const spaceBelow = window.innerHeight - rect.bottom;
    placeBelow = spaceAbove < 360 && spaceBelow > spaceAbove;
  }

  function handleMouseEnter(): void {
    updatePlacement();
    tooltip.onMouseEnter();
  }

  function handleFocusIn(): void {
    updatePlacement();
    tooltip.onFocusIn();
  }
</script>

<svelte:window onkeydown={tooltip.onWindowKeyDown} />

{#if src && !hasError}
  <span
    class="relative inline-flex shrink-0"
    role="group"
    onmouseenter={handleMouseEnter}
    onmouseleave={tooltip.onMouseLeave}
    onfocusin={handleFocusIn}
    onfocusout={tooltip.onFocusOut}
  >
    <button
      bind:this={triggerEl}
      type="button"
      class="border-soft hover:border-accent focus-visible:border-accent inline-flex cursor-zoom-in overflow-hidden rounded-sm border p-0 transition-colors"
      aria-label="Enlarge thumbnail: {alt}"
      aria-describedby={tooltip.visible ? previewId : undefined}
      onclick={tooltip.onTriggerClick}
      onkeydown={tooltip.onTriggerKeyDown}
    >
      <img
        {src}
        alt=""
        width={dimensions.width}
        height={dimensions.height}
        class="object-cover"
        style="width: {dimensions.width}px; height: {dimensions.height}px;"
        loading="lazy"
        onerror={() => (hasError = true)}
      />
    </button>

    {#if tooltip.visible}
      <div class="absolute left-0 z-50 {placeBelow ? 'top-full pt-2' : 'bottom-full pb-2'}">
        <div
          id={previewId}
          role="tooltip"
          class="border-border-hover bg-surface-raised rounded-overlay w-[500px] max-w-[calc(100vw-3rem)] border shadow-lg"
          style="animation: scale-in var(--duration-base) var(--ease-standard);"
        >
          <img
            {src}
            alt="{alt} (enlarged)"
            class="rounded-overlay h-auto max-h-[60vh] w-full object-contain"
          />
        </div>
      </div>
    {/if}
  </span>
{:else}
  <span
    class="border-soft bg-canvas text-muted inline-flex shrink-0 items-center justify-center rounded-sm border"
    style="width: {dimensions.width}px; height: {dimensions.height}px;"
    role="img"
    aria-label={alt}
  >
    <FileTextIcon class="h-4 w-4" aria-hidden="true" />
  </span>
{/if}
