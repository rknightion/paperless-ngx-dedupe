import { browser } from '$app/env';
import { theme } from './ThemeStore.svelte';

/**
 * Resolved design-system token values, for the places that cannot use a
 * `var()` reference.
 *
 * ECharts is the main one: it paints to a canvas via its own option object, so
 * it needs a colour *string*, not a custom property. Reading the token here
 * rather than hardcoding a literal keeps charts on the palette and lets them
 * follow the light/dark swap — but it means anything using these must re-read
 * them when the theme changes, because the value is a snapshot.
 */

/** Fallbacks match the light scope in app.css. Used during SSR, where there
 *  is no computed style to read. */
const FALLBACKS: Record<string, string> = {
  '--color-chart-1': '#00645c',
  '--color-chart-2': 'oklch(0.48 0.115 281)',
  '--color-chart-3': 'oklch(0.52 0.105 329)',
  '--color-chart-4': 'oklch(0.56 0.115 17)',
  '--color-chart-5': 'oklch(0.57 0.1 65)',
  '--color-chart-6': 'oklch(0.56 0.095 135)',
  '--color-accent': '#00645c',
  '--color-success': '#155d3a',
  '--color-warn': '#7c4304',
  '--color-ember': '#a02b21',
  '--color-ink': '#102e2e',
  '--color-ink-light': '#405860',
  '--color-muted': '#405d5d',
  '--color-soft': '#d0e2e2',
  '--color-border': '#d0e2e2',
  '--color-surface': '#ffffff',
  '--color-surface-raised': '#ffffff',
  '--color-canvas': '#ffffff',
  '--color-canvas-deep': '#eef5f5',
  '--font-sans': "'Space Grotesk', system-ui, sans-serif",
  '--font-mono': "'Space Grotesk', ui-monospace, monospace",
};

/**
 * Read one token off <html>. Reactive callers track the resolved scheme, since
 * a computed CSS property does not itself invalidate chart options.
 */
export function readToken(name: string): string {
  if (!browser) return FALLBACKS[name] ?? '';
  void theme.resolved;
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value || (FALLBACKS[name] ?? '');
}

/** Keep the order consistent across document and duplicate charts. */
export function chartPalette(): string[] {
  return [
    readToken('--color-chart-1'),
    readToken('--color-chart-2'),
    readToken('--color-chart-3'),
    readToken('--color-chart-4'),
    readToken('--color-chart-5'),
    readToken('--color-chart-6'),
  ];
}

/**
 * ECharts theme built from the current tokens. Re-read this on a theme change;
 * ECharts bakes theme values in at `init()`, so a chart must be disposed and
 * re-initialised rather than merely re-optioned.
 */
export function echartsTheme(): Record<string, unknown> {
  const ink = readToken('--color-ink-light');
  const muted = readToken('--color-muted');
  const border = readToken('--color-border');
  const mono = readToken('--font-mono');

  // Axis labels and legends are muted 12px; grid and axis lines use the
  // hairline border token. The tooltip is a raised surface with a hairline.
  const axis = {
    axisLine: { lineStyle: { color: border } },
    axisTick: { lineStyle: { color: border } },
    axisLabel: { color: muted, fontFamily: mono, fontSize: 12 },
    splitLine: { lineStyle: { color: border } },
  };

  return {
    color: chartPalette(),
    backgroundColor: 'transparent',
    textStyle: { color: ink, fontFamily: mono },
    title: { textStyle: { color: readToken('--color-ink') } },
    legend: { textStyle: { color: muted, fontFamily: mono, fontSize: 12 } },
    tooltip: {
      backgroundColor: readToken('--color-surface-raised'),
      borderColor: border,
      borderWidth: 1,
      textStyle: { color: ink, fontFamily: mono },
      extraCssText: 'border-radius: 16px;',
    },
    categoryAxis: axis,
    valueAxis: axis,
  };
}
