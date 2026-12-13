<script lang="ts">
  import type { Snippet } from 'svelte';

  interface Props {
    tone?: 'neutral' | 'accent' | 'success' | 'warn' | 'ember';
    size?: 'sm' | 'md';
    class?: string;
    children: Snippet;
  }

  let { tone = 'neutral', size = 'sm', class: className = '', children }: Props = $props();

  const TONES = {
    neutral: 'bg-status-info-bg text-status-info',
    accent: 'bg-accent-light text-accent',
    success: 'bg-success-light text-success',
    warn: 'bg-warn-light text-warn',
    ember: 'bg-ember-light text-ember',
  };
  const SIZES = { sm: 'px-1.5 py-0.5', md: 'px-2 py-1' } as const;
</script>

<span
  class="inline-flex items-center gap-1 rounded-sm text-xs font-semibold {TONES[tone]} {SIZES[
    size
  ]} {className}"
>
  {@render children()}
</span>
