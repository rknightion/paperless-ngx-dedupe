<script lang="ts">
  import type { Snippet } from 'svelte';
  import { type IconComponent } from './icon-types';
  import Spinner from './Spinner.svelte';

  interface Props {
    /**
     * primary = the one committing action in a view region. secondary/outline
     * for alternates, ghost for toolbar actions, destructive for deletes.
     *
     * There is deliberately no semantic-tint variant: state is a status word,
     * the accent is a solid fill. Giving a button a success or warn tint
     * collapses that distinction.
     */
    variant?: 'primary' | 'secondary' | 'ghost' | 'destructive' | 'outline';
    /** sm (26px) in table rows and toolbars, md (28px) default, lg (32px) for narrow layouts. */
    size?: 'sm' | 'md' | 'lg';
    icon?: IconComponent;
    iconRight?: IconComponent;
    loading?: boolean;
    disabled?: boolean;
    /** Renders an anchor instead of a button, with identical styling. */
    href?: string;
    /** Anchor only — marks the href as a download. */
    download?: boolean;
    type?: 'button' | 'submit' | 'reset';
    fullWidth?: boolean;
    title?: string;
    ariaLabel?: string;
    ariaExpanded?: boolean;
    ariaControls?: string;
    /** id of an element explaining the control, e.g. why it is disabled. */
    describedBy?: string;
    /** The button element, for callers that restore focus to a trigger. */
    ref?: HTMLButtonElement | null;
    class?: string;
    onclick?: (e: MouseEvent) => void;
    children?: Snippet;
  }

  let {
    variant = 'primary',
    size = 'md',
    icon: IconLeft,
    iconRight: IconRight,
    loading = false,
    disabled = false,
    href,
    download = false,
    type = 'button',
    fullWidth = false,
    title,
    ariaLabel,
    ariaExpanded,
    ariaControls,
    describedBy,
    ref = $bindable(null),
    class: className = '',
    onclick,
    children,
  }: Props = $props();

  // text-on-accent rather than text-white: the dark scope brightens the accent
  // and ember, and white on either drops below AA there.
  const VARIANTS = {
    primary: 'bg-action text-on-action hover:brightness-95 border border-transparent',
    secondary: 'bg-surface text-ink border-border-hover hover:bg-canvas-deep border',
    ghost: 'text-ink hover:bg-canvas-deep border border-transparent',
    destructive: 'bg-ember text-on-accent border border-transparent hover:brightness-92',
    outline: 'text-ink border-border-hover hover:bg-canvas-deep border',
  } as const;

  // Disabled is its own treatment, not a faded variant: disabled text, a
  // hairline, no fill. Loading keeps the variant look and shows the spinner.
  const DISABLED = 'bg-transparent text-disabled border-border border';

  const SIZES = {
    sm: 'h-7 text-sm px-2 rounded-md gap-1.5',
    md: 'h-8 text-sm px-3 rounded-md gap-1.5',
    lg: 'h-9 text-sm px-4 rounded-md gap-2',
  } as const;

  const ICON_SIZE = { sm: 13, md: 14, lg: 16 } as const;

  const inactive = $derived(disabled || loading);

  const classes = $derived(
    [
      fullWidth ? 'flex w-full' : 'inline-flex',
      'items-center justify-center font-semibold whitespace-nowrap transition-colors',
      disabled ? DISABLED : VARIANTS[variant],
      SIZES[size],
      inactive ? 'cursor-not-allowed' : 'cursor-pointer',
      className,
    ].join(' '),
  );
</script>

{#snippet inner()}
  {#if loading}
    <Spinner size="sm" label={null} />
  {:else if IconLeft}
    <IconLeft size={ICON_SIZE[size]} aria-hidden="true" />
  {/if}
  {@render children?.()}
  {#if IconRight}
    <IconRight size={ICON_SIZE[size]} aria-hidden="true" />
  {/if}
{/snippet}

{#if href && !inactive}
  <a
    {href}
    class={classes}
    {title}
    aria-label={ariaLabel}
    aria-describedby={describedBy}
    download={download || undefined}
    {onclick}
  >
    {@render inner()}
  </a>
{:else}
  <button
    bind:this={ref}
    {type}
    class={classes}
    disabled={inactive}
    {title}
    aria-label={ariaLabel}
    aria-expanded={ariaExpanded}
    aria-controls={ariaControls}
    aria-describedby={describedBy}
    aria-busy={loading ? 'true' : undefined}
    {onclick}
  >
    {@render inner()}
  </button>
{/if}
