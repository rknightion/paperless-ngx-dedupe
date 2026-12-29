<script lang="ts">
  interface Tab {
    value: string;
    label: string;
    /** Rendered in mono tabular muted type beside the label. */
    count?: number;
    /** Count tone remains optional for callers. */
    countTone?: 'neutral' | 'accent' | 'success' | 'warn' | 'ember';
    /** Renders an anchor instead of a button. */
    href?: string;
    /** Optional explicit ID for the tab button (button mode). */
    id?: string;
    /** Optional ID of the controlled tabpanel (button mode). */
    panelId?: string;
  }

  interface Props {
    tabs: Tab[];
    active: string;
    ariaLabel?: string;
    idPrefix?: string;
    class?: string;
    onchange?: (value: string) => void;
  }

  let {
    tabs,
    active,
    ariaLabel = 'Sections',
    idPrefix,
    class: className = '',
    onchange,
  }: Props = $props();

  let tablistRef = $state<HTMLDivElement | null>(null);

  // Underline tabs: 36px high, 2px accent underline when selected, ink when
  // selected and muted otherwise. No dark: variants, the tokens swap themselves.
  function tabClass(isActive: boolean): string {
    return `inline-flex h-9 items-center whitespace-nowrap border-b-2 px-2.5 sm:px-3.5 text-base font-medium transition-colors ${
      isActive ? 'border-accent text-ink' : 'border-transparent text-muted hover:text-ink'
    }`;
  }

  // Link tabs are navigation and take aria-current; button tabs are a real
  // tablist. role="tab" is only valid inside role="tablist", so the container
  // role has to follow which kind is in use rather than being fixed.
  const isNavigation = $derived(tabs.some((t) => t.href));
  const activeIndex = $derived(tabs.findIndex((t) => t.value === active));

  function tabId(tab: Tab): string | undefined {
    return tab.id ?? (idPrefix ? `${idPrefix}-tab-${tab.value}` : undefined);
  }

  function tabPanelId(tab: Tab): string | undefined {
    return tab.panelId ?? (idPrefix ? `${idPrefix}-panel-${tab.value}` : undefined);
  }

  function handleTabKeydown(event: KeyboardEvent, currentIndex: number) {
    if (event.altKey || event.ctrlKey || event.metaKey || tabs.length === 0) return;

    let nextIndex: number;
    switch (event.key) {
      case 'ArrowRight':
        nextIndex = (currentIndex + 1) % tabs.length;
        break;
      case 'ArrowLeft':
        nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
        break;
      case 'Home':
        nextIndex = 0;
        break;
      case 'End':
        nextIndex = tabs.length - 1;
        break;
      default:
        return;
    }

    event.preventDefault();
    const targetTab = tabs[nextIndex];
    if (!targetTab) return;
    onchange?.(targetTab.value);
    const tabElements = tablistRef?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    tabElements?.[nextIndex]?.focus();
  }
</script>

{#if isNavigation}
  <nav class="border-border flex flex-wrap border-b {className}" aria-label={ariaLabel}>
    {#each tabs as tab (tab.value)}
      {const isActive = $derived(tab.value === active)}
      <a href={tab.href} aria-current={isActive ? 'page' : undefined} class={tabClass(isActive)}>
        {tab.label}
        {#if tab.count}
          <span class="text-muted ml-1.5 font-mono tabular-nums">{tab.count}</span>
        {/if}
      </a>
    {/each}
  </nav>
{:else}
  <div
    bind:this={tablistRef}
    class="border-border flex flex-wrap border-b {className}"
    role="tablist"
    aria-label={ariaLabel}
  >
    {#each tabs as tab, index (tab.value)}
      {const isActive = $derived(tab.value === active)}
      <button
        type="button"
        role="tab"
        id={tabId(tab)}
        aria-selected={isActive}
        aria-controls={tabPanelId(tab)}
        tabindex={isActive || (activeIndex === -1 && index === 0) ? 0 : -1}
        class={tabClass(isActive)}
        onkeydown={(event) => handleTabKeydown(event, index)}
        onclick={() => onchange?.(tab.value)}
      >
        {tab.label}
        {#if tab.count}
          <span class="text-muted ml-1.5 font-mono tabular-nums">{tab.count}</span>
        {/if}
      </button>
    {/each}
  </div>
{/if}
