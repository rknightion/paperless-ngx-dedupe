<script lang="ts">
  import { Button, Toggle } from '$lib/components';
  import ModalDialog from '$lib/components/ui/ModalDialog.svelte';
  import { shortcutsPreference } from '$lib/shortcuts-preference.svelte';

  interface Props {
    open?: boolean;
    shortcuts: readonly (readonly [string, string])[];
    note: string;
  }

  let { open = $bindable(false), shortcuts, note }: Props = $props();
  const helpId = $props.id();
</script>

<ModalDialog {open} onclose={() => (open = false)} title="Keyboard shortcuts">
  <dl class="mt-4 space-y-3">
    {#each shortcuts as [key, description] (key)}
      <div class="grid grid-cols-[3rem_1fr] gap-3">
        <dt>
          <kbd class="border-border bg-canvas text-ink rounded-sm border px-2 py-0.5 text-xs">
            {key}
          </kbd>
        </dt>
        <dd class="text-muted text-sm">{description}</dd>
      </div>
    {/each}
  </dl>

  <div class="border-border mt-4 flex items-center justify-between gap-4 border-t pt-4">
    <div>
      <p class="text-ink text-sm font-medium">Single-key shortcuts</p>
      <p id={helpId} class="text-muted mt-0.5 text-xs">
        Turn off to prevent stray keystrokes or dictation from triggering actions. Saved per
        browser.
      </p>
    </div>
    <Toggle
      checked={shortcutsPreference.enabled}
      ariaLabel="Single-key shortcuts"
      describedBy={helpId}
      onchange={(checked) => shortcutsPreference.set(checked)}
    />
  </div>

  <p class="text-muted mt-4 text-sm">{note}</p>

  <div class="mt-5 flex justify-end">
    <Button variant="secondary" onclick={() => (open = false)}>Close</Button>
  </div>
</ModalDialog>
