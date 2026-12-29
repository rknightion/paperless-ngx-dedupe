<script lang="ts">
  import { onMount } from 'svelte';
  import { Button, Checkbox, TextField } from '$lib/components';
  import {
    createCustomFieldSelections,
    isCustomFieldSelectionDisabled,
    serializeCustomFieldSelections,
    staleCustomFieldPolicyEntries,
    toggleCustomFieldSelection,
    type AvailableCustomField,
    type CustomFieldPolicySnapshot,
    type CustomFieldSelection,
  } from './CustomFieldPolicySettings.svelte.js';

  let { enabled = $bindable(), saving }: { enabled: boolean; saving: boolean } = $props();

  let availableFields = $state<AvailableCustomField[]>([]);
  let policy = $state<CustomFieldPolicySnapshot[]>([]);
  let selections = $state<CustomFieldSelection[]>([]);
  let loading = $state(true);
  let dirty = $state(false);
  let loadError = $state<string | null>(null);

  const selectedCount = $derived(selections.filter(({ selected }) => selected).length);
  const staleEntries = $derived(staleCustomFieldPolicyEntries(availableFields, policy));

  function fieldFor(fieldId: number): AvailableCustomField | undefined {
    return availableFields.find(({ id }) => id === fieldId);
  }

  function toggle(fieldId: number): void {
    selections = toggleCustomFieldSelection(selections, fieldId);
    dirty = true;
  }

  function updateGuidance(fieldId: number, guidance: string): void {
    selections = selections.map((selection) =>
      selection.fieldId === fieldId ? { ...selection, guidance } : selection,
    );
    dirty = true;
  }

  async function loadPolicy(): Promise<void> {
    loading = true;
    loadError = null;
    try {
      const response = await fetch('/api/v1/ai/custom-fields/policy');
      const body = await response.json();
      if (!response.ok) throw new Error('Unable to load Paperless custom fields');
      availableFields = body.data?.availableFields ?? [];
      policy = body.data?.policy ?? [];
      selections = createCustomFieldSelections(availableFields, policy);
      dirty = false;
    } catch {
      loadError =
        'Custom fields could not be loaded from Paperless-NGX. Try again before enabling.';
    } finally {
      loading = false;
    }
  }

  export function clearsPolicy(): boolean {
    return dirty && selectedCount === 0;
  }

  export async function savePolicy(): Promise<boolean> {
    if (!dirty) return false;
    if (loading) throw new Error('Custom fields are still loading');
    const response = await fetch('/api/v1/ai/custom-fields/policy', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fields: serializeCustomFieldSelections(selections) }),
    });
    if (!response.ok) throw new Error('Custom-field selection was not saved');
    const body = await response.json();
    policy = body.data.policy;
    selections = createCustomFieldSelections(availableFields, policy);
    dirty = false;
    return true;
  }

  onMount(loadPolicy);
</script>

<fieldset class="w-full" disabled={saving}>
  <label class="text-muted flex items-center gap-2 text-sm">
    <Checkbox bind:checked={enabled} disabled={loading || (selectedCount === 0 && !enabled)} />
    Custom Fields
  </label>
  <p class="text-muted mt-1 text-xs">
    Select up to 50 existing Paperless-NGX fields. AI only recommends values; every value remains
    review-only and no field is created or applied automatically.
  </p>

  {#if loading}
    <p class="text-muted mt-3 text-xs" role="status">Loading Paperless custom fields…</p>
  {:else}
    {#if staleEntries.length > 0}
      <p class="text-warn mt-3 text-xs" role="alert">
        {staleEntries.length} saved field {staleEntries.length === 1
          ? 'definition needs'
          : 'definitions need'}
        review because Paperless changed. Amend the selection and save the AI configuration before processing.
      </p>
    {/if}

    <div class="border-border mt-3 max-h-80 space-y-3 overflow-y-auto border p-3">
      {#if availableFields.length === 0}
        <p class="text-muted text-xs">No supported Paperless custom fields are available.</p>
      {/if}
      {#each selections as selection (selection.fieldId)}
        {const field = $derived(fieldFor(selection.fieldId))}
        {#if field}
          <div class="border-soft border-b pb-3 last:border-0 last:pb-0">
            <label class="text-ink flex items-start gap-2 text-sm">
              <Checkbox
                checked={selection.selected}
                onchange={() => toggle(selection.fieldId)}
                disabled={isCustomFieldSelectionDisabled(selection, selectedCount)}
                class="mt-0.5"
              />
              <span>
                <span class="font-medium">{field.name}</span>
                <span class="text-muted ml-2 font-mono text-xs">
                  {field.dataType} · ID {field.id}
                </span>
              </span>
            </label>
            {#if selection.selected}
              <TextField
                id={`custom-field-guidance-${field.id}`}
                label="Optional extraction guidance"
                value={selection.guidance}
                oninput={(event) =>
                  updateGuidance(
                    selection.fieldId,
                    (event.currentTarget as HTMLInputElement).value,
                  )}
                maxlength={500}
                placeholder="For example: use the final amount due"
                class="mt-2"
              />
            {/if}
          </div>
        {/if}
      {/each}
    </div>

    <div class="mt-3 flex items-center gap-3">
      <Button variant="outline" size="sm" onclick={loadPolicy}>Refresh from Paperless</Button>
      <span class="text-muted text-xs">{selectedCount}/50 selected</span>
    </div>
  {/if}

  {#if loadError}
    <p class="border-ember text-ember mt-2 border-l-2 py-1 pl-3 text-xs" role="alert">
      {loadError}
    </p>
  {/if}
</fieldset>
