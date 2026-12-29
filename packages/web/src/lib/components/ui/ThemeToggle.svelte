<script lang="ts">
  import DesktopIcon from 'phosphor-svelte/lib/DesktopIcon';
  import MoonIcon from 'phosphor-svelte/lib/MoonIcon';
  import SunIcon from 'phosphor-svelte/lib/SunIcon';
  import { type IconComponent } from './icon-types';
  import { theme, type ThemePreference } from '$lib/theme/ThemeStore.svelte';

  const OPTIONS: { value: ThemePreference; label: string; icon: IconComponent }[] = [
    { value: 'light', label: 'Light', icon: SunIcon },
    { value: 'dark', label: 'Dark', icon: MoonIcon },
    { value: 'system', label: 'System', icon: DesktopIcon },
  ];

  function handleKeydown(event: KeyboardEvent, index: number) {
    let step: number;
    switch (event.key) {
      case 'ArrowLeft':
      case 'ArrowUp':
        step = -1;
        break;
      case 'ArrowRight':
      case 'ArrowDown':
        step = 1;
        break;
      default:
        return;
    }

    event.preventDefault();
    const nextIndex = (index + step + OPTIONS.length) % OPTIONS.length;
    theme.set(OPTIONS[nextIndex].value);
    const radio = event.currentTarget as HTMLButtonElement;
    radio.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[nextIndex]?.focus();
  }
</script>

<div
  class="border-sidebar-border flex items-center gap-0.5 rounded-md border p-0.5"
  role="radiogroup"
  aria-label="Colour theme"
>
  {#each OPTIONS as option, index (option.value)}
    {@const active = theme.preference === option.value}
    <button
      type="button"
      role="radio"
      aria-checked={active}
      tabindex={active ? 0 : -1}
      aria-label={option.label}
      title={option.label}
      class="flex flex-1 items-center justify-center rounded-sm py-1.5 transition-colors {active
        ? 'bg-sidebar-active text-sidebar-ink-active'
        : 'text-sidebar-ink hover:bg-sidebar-hover'}"
      onclick={() => theme.set(option.value)}
      onkeydown={(event) => handleKeydown(event, index)}
    >
      <option.icon size={17} aria-hidden="true" />
    </button>
  {/each}
</div>

<style>
  @media (forced-colors: active) {
    button {
      border: 1px solid transparent;
    }

    button[aria-checked='true'] {
      forced-color-adjust: none;
      background-color: Highlight;
      border-color: Highlight;
      color: HighlightText;
    }

    button[aria-checked='true']:focus-visible {
      outline-color: Highlight;
    }
  }
</style>
