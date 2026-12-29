<script lang="ts">
  import { page } from '$app/state';
  import { goto } from '$app/navigation';
  import { Button, ConfidenceBadge, EChart, Select, TextField } from '$lib/components';
  import { formatConfidence } from '$lib/components/ui/confidence';
  import type { ECharts } from 'echarts';
  import type { GraphNode, GraphEdge } from '@paperless-dedupe/core';
  import { chartPalette, readToken } from '$lib/theme/tokens';
  import { formatGraphStatus, formatGraphTooltip } from '$lib/duplicates/graph-tooltip';
  import {
    formatConfidencePercentInput,
    normalizeConfidencePercentInput,
  } from '$lib/duplicates/confidence-filter';

  const EXPLORER_PAGE_SIZE = 20;

  let { data } = $props();

  let selectedNode: GraphNode | null = $state(null);
  let selectedEdge: (GraphEdge & { sourceTitle: string; targetTitle: string }) | null =
    $state(null);
  let nodePage = $state(0);
  let edgePage = $state(0);

  // Correspondents cycle the design system's six-series chart ramp rather than
  // inventing a palette. More correspondents than series is expected here —
  // colour separates neighbours in the graph, it is not a legend key.
  const correspondentPalette = $derived(chartPalette());

  const correspondentColors = $derived.by(() => {
    const palette = correspondentPalette;
    const correspondents = [
      ...new Set(data.graph.nodes.map((node) => node.correspondent ?? 'Unknown')),
    ];
    return new Map(
      correspondents.map((correspondent, i) => [correspondent, palette[i % palette.length]]),
    );
  });

  let nodeMap = $derived(new Map(data.graph.nodes.map((n) => [n.id, n])));

  const totalNodePages = $derived(
    Math.max(1, Math.ceil(data.graph.nodes.length / EXPLORER_PAGE_SIZE)),
  );
  const totalEdgePages = $derived(
    Math.max(1, Math.ceil(data.graph.edges.length / EXPLORER_PAGE_SIZE)),
  );
  const clampedNodePage = $derived(Math.min(nodePage, totalNodePages - 1));
  const clampedEdgePage = $derived(Math.min(edgePage, totalEdgePages - 1));

  const visibleNodes = $derived(
    data.graph.nodes.slice(
      clampedNodePage * EXPLORER_PAGE_SIZE,
      (clampedNodePage + 1) * EXPLORER_PAGE_SIZE,
    ),
  );
  const visibleEdges = $derived(
    data.graph.edges.slice(
      clampedEdgePage * EXPLORER_PAGE_SIZE,
      (clampedEdgePage + 1) * EXPLORER_PAGE_SIZE,
    ),
  );

  const nodeStart = $derived(clampedNodePage * EXPLORER_PAGE_SIZE + 1);
  const nodeEnd = $derived(
    Math.min((clampedNodePage + 1) * EXPLORER_PAGE_SIZE, data.graph.nodes.length),
  );
  const edgeStart = $derived(clampedEdgePage * EXPLORER_PAGE_SIZE + 1);
  const edgeEnd = $derived(
    Math.min((clampedEdgePage + 1) * EXPLORER_PAGE_SIZE, data.graph.edges.length),
  );

  const selectionAnnouncement = $derived.by(() => {
    if (selectedNode) {
      return `Selected document ${selectedNode.title}, appears in ${selectedNode.groupCount} ${selectedNode.groupCount === 1 ? 'group' : 'groups'}.`;
    }
    if (selectedEdge) {
      return `Selected connection between ${selectedEdge.sourceTitle} and ${selectedEdge.targetTitle}, ${formatConfidence(selectedEdge.confidenceScore)} confidence, status ${formatGraphStatus(selectedEdge.status)}.`;
    }
    return '';
  });

  $effect(() => {
    void data.graph;
    nodePage = 0;
    edgePage = 0;
  });

  // Edge status is carried by colour and line style together, so it never
  // rests on colour alone. ECharts takes resolved colours. The dashed (5 3)
  // and dotted (1.5 3) patterns are also shown in the legend below.

  const edgeColors = $derived({
    deleted: readToken('--color-success'),
    ignored: readToken('--color-muted'),
    falsePositive: readToken('--color-muted'),
    pending: readToken('--color-chart-1'),
  });

  function edgeStyle(e: GraphEdge): { color: string; type: number[] | 'solid' } {
    if (e.status === 'deleted') return { color: edgeColors.deleted, type: 'solid' };
    if (e.status === 'ignored') return { color: edgeColors.ignored, type: [1.5, 3] };
    if (e.status === 'false_positive') {
      return { color: edgeColors.falsePositive, type: [5, 3] };
    }
    return { color: edgeColors.pending, type: 'solid' };
  }

  // Legend rows, in the same order as the status filter. Markup takes var()
  // references directly and follows the theme; keep in step with edgeStyle().
  const EDGE_LEGEND: { label: string; token: string; dash?: string }[] = [
    { label: 'Pending (solid line)', token: '--color-chart-1' },
    { label: 'Deleted (solid line, green)', token: '--color-success' },
    { label: 'False Positive (dashed line, grey)', token: '--color-muted', dash: '5 3' },
    { label: 'Ignored (dotted line, grey)', token: '--color-muted', dash: '1.5 3' },
  ];

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let chartOption: any = $derived({
    tooltip: {
      trigger: 'item',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      formatter: (params: any) => formatGraphTooltip(params, nodeMap),
    },
    series: [
      {
        type: 'graph',
        layout: 'force',
        roam: true,
        draggable: true,
        force: {
          repulsion: 200,
          edgeLength: [80, 250],
          gravity: 0.1,
        },
        emphasis: {
          focus: 'adjacency',
          lineStyle: { width: 4 },
        },
        label: {
          show: true,
          position: 'right',
          color: readToken('--color-ink-light'),
          fontFamily: readToken('--font-sans'),
          fontSize: 11,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          formatter: (params: any) => {
            const d = params.data as { meta: GraphNode };
            const title = d.meta.title;
            return title.length > 30 ? title.slice(0, 27) + '...' : title;
          },
        },
        data: data.graph.nodes.map((n) => ({
          name: n.id,
          symbolSize: Math.max(16, Math.min(40, 12 + n.groupCount * 8)),
          itemStyle: {
            color: correspondentColors.get(n.correspondent ?? 'Unknown'),
          },
          meta: n,
        })),
        edges: data.graph.edges.map((e) => ({
          source: e.source,
          target: e.target,
          lineStyle: {
            width: Math.max(1, e.confidenceScore * 5),
            ...edgeStyle(e),
            opacity: 0.85,
          },
          meta: e,
        })),
      },
    ],
  });

  function selectNode(node: GraphNode) {
    selectedNode = node;
    selectedEdge = null;
  }

  function selectEdge(edge: GraphEdge) {
    selectedEdge = {
      ...edge,
      sourceTitle: nodeMap.get(edge.source)?.title ?? 'Unknown',
      targetTitle: nodeMap.get(edge.target)?.title ?? 'Unknown',
    };
    selectedNode = null;
  }

  function handleChartReady(chart: ECharts) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    chart.on('click', (params: any) => {
      if (params.dataType === 'node') {
        const d = params.data as { meta: GraphNode };
        selectNode(d.meta);
      } else if (params.dataType === 'edge') {
        const d = params.data as { meta: GraphEdge };
        selectEdge(d.meta);
      }
    });
  }

  // Filter helpers
  function applyFilters(updates: Record<string, string>) {
    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const params = new URLSearchParams(page.url.searchParams.toString());
    for (const [key, value] of Object.entries(updates)) {
      if (value) {
        params.set(key, value);
      } else {
        params.delete(key);
      }
    }
    goto(`?${params.toString()}`, { replace: true });
  }

  function handleMinConfidence(e: Event) {
    const input = e.target as HTMLInputElement;
    const { paramValue, displayValue } = normalizeConfidencePercentInput(input.value);
    input.value = displayValue;
    applyFilters({ minConfidence: paramValue });
  }

  function handleMaxGroups(value: string) {
    applyFilters({ maxGroups: value });
  }

  function handleStatusChange(value: string) {
    applyFilters({ status: value === 'all' ? '' : value });
  }

  let currentStatus = $derived(() => {
    return page.url.searchParams.get('status') ?? 'all';
  });
</script>

<svelte:head>
  <title>Similarity Graph - Paperless NGX Dedupe</title>
</svelte:head>

<div class="space-y-4">
  <!-- Page Header -->
  <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
    <div class="flex items-center gap-3">
      <h1 class="text-ink text-2xl font-bold tracking-tight">Similarity Graph</h1>
    </div>
    <Button variant="secondary" href="/duplicates">Back to List</Button>
  </div>

  <!-- Info Bar -->
  <div class="text-muted font-mono text-xs tabular-nums">
    Showing {data.graph.groupsIncluded} of {data.graph.totalGroupsMatched} groups ({data.graph.nodes
      .length} documents, {data.graph.edges.length} connections)
  </div>

  <!-- Filter Bar -->
  <div class="panel">
    <div class="flex flex-wrap items-end gap-4">
      <TextField
        id="graph-min-confidence"
        label="Min Confidence"
        type="number"
        min={0}
        max={100}
        placeholder="0"
        value={formatConfidencePercentInput(page.url.searchParams.get('minConfidence'))}
        onchange={handleMinConfidence}
        class="w-28"
      />

      <Select
        id="graph-max-groups"
        label="Max Groups"
        value={page.url.searchParams.get('maxGroups') ?? '100'}
        onchange={handleMaxGroups}
        options={[
          { value: '25', label: '25' },
          { value: '50', label: '50' },
          { value: '100', label: '100' },
          { value: '200', label: '200' },
          { value: '500', label: '500' },
        ]}
      />

      <Select
        id="graph-status"
        label="Status"
        value={currentStatus()}
        onchange={handleStatusChange}
        options={[
          { value: 'all', label: 'All' },
          { value: 'pending', label: 'Pending' },
          { value: 'false_positive', label: 'False Positive' },
          { value: 'ignored', label: 'Ignored' },
          { value: 'deleted', label: 'Deleted' },
        ]}
      />
    </div>
  </div>

  <!-- Graph + Explorer + Detail Panel -->
  <div class="flex flex-col gap-4 lg:flex-row lg:items-start">
    <div class="min-w-0 flex-1 space-y-4">
      <!-- Graph -->
      <div class="border-soft bg-canvas-deep relative overflow-hidden border">
        {#if data.graph.nodes.length > 0}
          <EChart
            option={chartOption}
            height="560px"
            ariaLabel={`Similarity graph showing ${data.graph.nodes.length} documents and ${data.graph.edges.length} connections`}
            onChartReady={handleChartReady}
          />
        {:else}
          <div class="flex h-96 items-center justify-center">
            <p class="text-muted">
              No data to display. Try adjusting filters or run analysis first.
            </p>
          </div>
        {/if}

        <!-- Legend (overlay inside graph) -->
        <div
          class="border-soft bg-surface border-t px-4 py-3 lg:absolute lg:bottom-3 lg:left-3 lg:border"
        >
          <h2 class="label-micro mb-2">Legend</h2>
          <div class="flex flex-wrap gap-6 text-xs">
            <div class="space-y-1">
              <p class="text-muted font-medium">Edge status (colour and line style)</p>
              {#each EDGE_LEGEND as row (row.label)}
                <div class="flex items-center gap-1.5">
                  <svg width="24" height="4" viewBox="0 0 24 4" aria-hidden="true" class="shrink-0">
                    <line
                      x1="0"
                      y1="2"
                      x2="24"
                      y2="2"
                      style="stroke: var({row.token})"
                      stroke-width="2"
                      stroke-dasharray={row.dash}
                    />
                  </svg>
                  <span class="text-ink">{row.label}</span>
                </div>
              {/each}
            </div>
            <div class="space-y-1">
              <p class="text-muted font-medium">Node Size</p>
              <p class="text-ink">Larger = appears in more groups</p>
            </div>
            <div class="space-y-1">
              <p class="text-muted font-medium">Node Color</p>
              <p class="text-ink">Grouped by correspondent, colours repeat after six</p>
            </div>
            <div class="space-y-1">
              <p class="text-muted font-medium">Edge Width</p>
              <p class="text-ink">Thicker = higher confidence</p>
            </div>
          </div>
        </div>
      </div>

      <!-- Bounded Keyboard Graph Explorer -->
      {#if data.graph.nodes.length > 0 || data.graph.edges.length > 0}
        <section aria-labelledby="graph-explorer-heading" class="panel space-y-4">
          <div>
            <h2 id="graph-explorer-heading" class="text-ink text-lg font-semibold">
              Keyboard graph explorer
            </h2>
            <p class="text-muted mt-0.5 text-sm">
              Select a document or connection to inspect its details in the panel.
            </p>
          </div>

          <p class="sr-only" aria-live="polite" aria-atomic="true">
            {selectionAnnouncement}
          </p>

          <div class="grid gap-4 md:grid-cols-2">
            <div class="space-y-2">
              <div class="flex items-baseline justify-between gap-2">
                <h3 class="label-micro">Documents ({data.graph.nodes.length})</h3>
                {#if totalNodePages > 1}
                  <span class="text-muted font-mono text-xs tabular-nums">
                    {nodeStart}-{nodeEnd} of {data.graph.nodes.length}
                  </span>
                {/if}
              </div>
              <ul class="space-y-1.5" aria-label="Graph documents">
                {#each visibleNodes as node (node.id)}
                  {const isSelected = $derived(selectedNode?.id === node.id)}
                  <li>
                    <button
                      type="button"
                      aria-pressed={isSelected}
                      onclick={() => selectNode(node)}
                      class="w-full rounded-md border px-3 py-2 text-left transition-colors {isSelected
                        ? 'border-accent bg-selected'
                        : 'border-border bg-canvas hover:bg-canvas-deep'}"
                    >
                      <span class="text-ink block text-sm font-medium [overflow-wrap:anywhere]">
                        {node.title}
                      </span>
                      <span class="text-muted mt-0.5 block font-mono text-xs tabular-nums">
                        ID #{node.paperlessId} &middot; {node.correspondent ?? 'No correspondent'}
                        &middot; {node.groupCount}
                        {node.groupCount === 1 ? 'group' : 'groups'}
                      </span>
                    </button>
                  </li>
                {/each}
              </ul>
              {#if totalNodePages > 1}
                <div class="flex items-center justify-between gap-2 pt-1">
                  <Button
                    variant="secondary"
                    size="sm"
                    ariaLabel="Previous documents page"
                    disabled={clampedNodePage === 0}
                    onclick={() => {
                      nodePage = Math.max(0, clampedNodePage - 1);
                    }}
                  >
                    Previous
                  </Button>
                  <span class="text-muted font-mono text-xs tabular-nums">
                    Page {clampedNodePage + 1} of {totalNodePages}
                  </span>
                  <Button
                    variant="secondary"
                    size="sm"
                    ariaLabel="Next documents page"
                    disabled={clampedNodePage >= totalNodePages - 1}
                    onclick={() => {
                      nodePage = Math.min(totalNodePages - 1, clampedNodePage + 1);
                    }}
                  >
                    Next
                  </Button>
                </div>
              {/if}
            </div>

            <div class="space-y-2">
              <div class="flex items-baseline justify-between gap-2">
                <h3 class="label-micro">Connections ({data.graph.edges.length})</h3>
                {#if totalEdgePages > 1}
                  <span class="text-muted font-mono text-xs tabular-nums">
                    {edgeStart}-{edgeEnd} of {data.graph.edges.length}
                  </span>
                {/if}
              </div>
              <ul class="space-y-1.5" aria-label="Graph connections">
                {#each visibleEdges as edge (`${edge.groupId}:${edge.source}:${edge.target}`)}
                  {const sourceTitle = $derived(nodeMap.get(edge.source)?.title ?? 'Unknown')}
                  {const targetTitle = $derived(nodeMap.get(edge.target)?.title ?? 'Unknown')}
                  {const isSelected = $derived(
                    selectedEdge?.groupId === edge.groupId &&
                      selectedEdge?.source === edge.source &&
                      selectedEdge?.target === edge.target,
                  )}
                  <li>
                    <button
                      type="button"
                      aria-pressed={isSelected}
                      onclick={() => selectEdge(edge)}
                      class="w-full rounded-md border px-3 py-2 text-left transition-colors {isSelected
                        ? 'border-accent bg-selected'
                        : 'border-border bg-canvas hover:bg-canvas-deep'}"
                    >
                      <span class="text-ink block text-sm font-medium [overflow-wrap:anywhere]">
                        {sourceTitle} &harr; {targetTitle}
                      </span>
                      <span class="text-muted mt-0.5 block font-mono text-xs tabular-nums">
                        {formatConfidence(edge.confidenceScore)} confidence &middot;
                        {formatGraphStatus(edge.status)}
                      </span>
                    </button>
                  </li>
                {/each}
              </ul>
              {#if totalEdgePages > 1}
                <div class="flex items-center justify-between gap-2 pt-1">
                  <Button
                    variant="secondary"
                    size="sm"
                    ariaLabel="Previous connections page"
                    disabled={clampedEdgePage === 0}
                    onclick={() => {
                      edgePage = Math.max(0, clampedEdgePage - 1);
                    }}
                  >
                    Previous
                  </Button>
                  <span class="text-muted font-mono text-xs tabular-nums">
                    Page {clampedEdgePage + 1} of {totalEdgePages}
                  </span>
                  <Button
                    variant="secondary"
                    size="sm"
                    ariaLabel="Next connections page"
                    disabled={clampedEdgePage >= totalEdgePages - 1}
                    onclick={() => {
                      edgePage = Math.min(totalEdgePages - 1, clampedEdgePage + 1);
                    }}
                  >
                    Next
                  </Button>
                </div>
              {/if}
            </div>
          </div>
        </section>
      {/if}
    </div>

    <!-- Detail Panel -->
    {#if selectedNode || selectedEdge}
      <aside
        aria-label="Selected item details"
        class="panel w-full shrink-0 space-y-4 lg:sticky lg:top-4 lg:w-80"
      >
        {#if selectedNode}
          <div>
            <h2 class="text-ink text-lg font-semibold">Document Details</h2>
            <dl class="mt-2 space-y-2 text-sm">
              <div>
                <dt class="text-muted">Title</dt>
                <dd class="text-ink">{selectedNode.title}</dd>
              </div>
              <div>
                <dt class="text-muted">Paperless ID</dt>
                <dd class="text-ink font-mono tabular-nums">{selectedNode.paperlessId}</dd>
              </div>
              <div>
                <dt class="text-muted">Correspondent</dt>
                <dd class="text-ink">{selectedNode.correspondent ?? 'N/A'}</dd>
              </div>
              <div>
                <dt class="text-muted">Document Type</dt>
                <dd class="text-ink">{selectedNode.documentType ?? 'N/A'}</dd>
              </div>
              <div>
                <dt class="text-muted">Appears in Groups</dt>
                <dd class="text-ink font-mono tabular-nums">{selectedNode.groupCount}</dd>
              </div>
            </dl>
          </div>
        {/if}

        {#if selectedEdge}
          <div>
            <h2 class="text-ink text-lg font-semibold">Connection Details</h2>
            <dl class="mt-2 space-y-2 text-sm">
              <div>
                <dt class="text-muted">Confidence</dt>
                <dd><ConfidenceBadge score={selectedEdge.confidenceScore} /></dd>
              </div>
              <div>
                <dt class="text-muted">Documents</dt>
                <dd class="text-ink">
                  {selectedEdge.sourceTitle} &harr; {selectedEdge.targetTitle}
                </dd>
              </div>
              <div>
                <dt class="text-muted">Status</dt>
                <dd class="text-ink capitalize">
                  {formatGraphStatus(selectedEdge.status)}
                </dd>
              </div>
            </dl>
            <Button size="sm" href="/duplicates/{selectedEdge.groupId}" class="mt-3">
              View Group
            </Button>
          </div>
        {/if}

        <Button
          variant="ghost"
          size="sm"
          onclick={() => {
            selectedNode = null;
            selectedEdge = null;
          }}
        >
          Close panel
        </Button>
      </aside>
    {/if}
  </div>
</div>
