<script module lang="ts">
  export interface EChartTableData {
    caption: string;
    columns: string[];
    rows: (string | number)[][];
  }
</script>

<script lang="ts">
  import { onMount, tick } from 'svelte';
  import type { EChartsOption, ECharts } from 'echarts';
  import type * as EChartsNS from 'echarts';
  import { theme } from '$lib/theme/ThemeStore.svelte';
  import { echartsTheme } from '$lib/theme/tokens';

  interface Props {
    option: EChartsOption;
    height?: string;
    class?: string;
    ariaLabel?: string;
    tableData?: EChartTableData;
    onChartReady?: (chart: ECharts) => void;
  }

  let {
    option,
    height = '300px',
    class: className = '',
    ariaLabel,
    tableData,
    onChartReady,
  }: Props = $props();

  let container: HTMLDivElement;
  let chart: ECharts | undefined;
  let loading = $state(true);
  let echartsModule: typeof EChartsNS | undefined;
  let resizeObserver: ResizeObserver | undefined;

  const THEME_NAME = 'm7kni';

  function withAriaOption(baseOption: EChartsOption, label?: string): EChartsOption {
    const callerAria =
      baseOption.aria && typeof baseOption.aria === 'object' ? baseOption.aria : undefined;
    const callerLabel =
      callerAria &&
      'label' in callerAria &&
      callerAria.label &&
      typeof callerAria.label === 'object'
        ? callerAria.label
        : undefined;

    return {
      ...baseOption,
      aria: {
        enabled: true,
        ...callerAria,
        label: {
          enabled: true,
          ...(label ? { description: label } : {}),
          ...callerLabel,
        },
      },
    };
  }

  function build(echarts: typeof EChartsNS) {
    if (!container?.isConnected) return;

    // Registered from the live tokens rather than literals, so the palette
    // follows the light/dark swap. ECharts bakes theme values in at init(),
    // which is why a theme change disposes and rebuilds rather than
    // re-optioning an existing instance.
    echarts.registerTheme(THEME_NAME, echartsTheme());

    // SVG renderer, so chart text renders in the real UI fonts.
    chart = echarts.init(container, THEME_NAME, { renderer: 'svg' });
    chart.setOption(withAriaOption(option, ariaLabel));
    loading = false;
    onChartReady?.(chart);

    resizeObserver = new ResizeObserver(() => chart?.resize());
    resizeObserver.observe(container);
  }

  function teardown() {
    resizeObserver?.disconnect();
    resizeObserver = undefined;
    chart?.dispose();
    chart = undefined;
  }

  onMount(() => {
    import('echarts').then((echarts) => {
      echartsModule = echarts;
      build(echarts);
    });

    return teardown;
  });

  // Rebuild on a theme change. `theme.resolved` is the read that makes this
  // reactive; the tokens themselves are plain CSS and cannot be tracked.
  let lastTheme = $state<string | undefined>(undefined);
  $effect(() => {
    const resolved = theme.resolved;
    if (!echartsModule || !chart) {
      lastTheme = resolved;
      return;
    }
    if (lastTheme === resolved) return;
    lastTheme = resolved;

    const mod = echartsModule;
    teardown();
    // Let the class change land on <html> before re-reading computed styles.
    void tick().then(() => build(mod));
  });

  $effect(() => {
    const currentOption = withAriaOption(option, ariaLabel);
    chart?.setOption(currentOption);
  });
</script>

<div class={className}>
  <div class="relative w-full" style="height: {height}">
    {#if loading}
      <div
        class="bg-canvas-deep absolute inset-0 flex items-center justify-center"
        style="animation: pulse-soft 2s ease-in-out infinite;"
      >
        <span class="text-muted text-sm">Loading chart...</span>
      </div>
    {/if}
    <div
      bind:this={container}
      class="h-full w-full"
      role={ariaLabel ? 'img' : undefined}
      aria-label={ariaLabel}
    ></div>
  </div>

  {#if tableData && tableData.rows.length > 0}
    <details class="mt-2">
      <summary
        class="text-muted hover:text-ink inline-flex cursor-pointer items-center py-1 text-xs font-medium select-none"
      >
        View data
      </summary>
      <div class="border-border bg-canvas mt-2 max-h-72 overflow-auto rounded-md border">
        <table class="w-full text-left text-xs">
          <caption class="sr-only">{tableData.caption}</caption>
          <thead>
            <tr class="border-border-hover border-b">
              {#each tableData.columns as col, colIdx (`${colIdx}-${col}`)}
                <th scope="col" class="label-micro px-3 py-2">{col}</th>
              {/each}
            </tr>
          </thead>
          <tbody>
            {#each tableData.rows as row, rowIdx (rowIdx)}
              <tr class="border-soft border-b last:border-0">
                {#each row as cell, cellIdx (`${rowIdx}-${cellIdx}`)}
                  <td
                    class="text-ink px-3 py-1.5 {typeof cell === 'number'
                      ? 'font-mono tabular-nums'
                      : ''}"
                  >
                    {cell}
                  </td>
                {/each}
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    </details>
  {/if}
</div>
