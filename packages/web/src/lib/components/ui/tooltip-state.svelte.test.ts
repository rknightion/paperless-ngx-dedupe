import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTooltipState } from './tooltip-state.svelte.js';

describe('createTooltipState', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('opens on focus, dismisses on Escape without losing focus, and resets on blur', () => {
    const state = createTooltipState(100);
    expect(state.visible).toBe(false);

    state.onFocusIn();
    expect(state.visible).toBe(true);

    const stopPropagation = vi.fn();
    state.onTriggerKeyDown({
      key: 'Escape',
      stopPropagation,
    } as unknown as KeyboardEvent);
    expect(stopPropagation).toHaveBeenCalledTimes(1);
    expect(state.visible).toBe(false);

    // Reopens if user clicks trigger after Escape while still focused
    state.onTriggerClick();
    expect(state.visible).toBe(true);

    // Moving focus to another element inside the wrapper keeps it open
    const child = {} as Node;
    state.onFocusOut({
      currentTarget: { contains: (node: Node | null) => node === child },
      relatedTarget: child,
    } as unknown as FocusEvent);
    expect(state.visible).toBe(true);

    // Moving focus outside closes it and allows reopening on next focus
    state.onFocusOut({
      currentTarget: { contains: () => false },
      relatedTarget: null,
    } as unknown as FocusEvent);
    expect(state.visible).toBe(false);

    state.onFocusIn();
    expect(state.visible).toBe(true);
    state.cleanup();
  });

  it('delays pointer close so moving across hover bridge cancels close, and closes on Escape while hovered', () => {
    const state = createTooltipState(100);

    state.onMouseEnter();
    expect(state.visible).toBe(true);

    // Pointer briefly leaves and re-enters within closeDelayMs
    state.onMouseLeave();
    vi.advanceTimersByTime(50);
    expect(state.visible).toBe(true);

    state.onMouseEnter();
    vi.advanceTimersByTime(100);
    expect(state.visible).toBe(true);

    // Pressing Escape while hovered without focus dismisses immediately
    state.onWindowKeyDown({ key: 'Escape' } as KeyboardEvent);
    expect(state.visible).toBe(false);

    // Leaving after Escape clears dismissed state so hovering again reopens
    state.onMouseLeave();
    vi.advanceTimersByTime(100);
    state.onMouseEnter();
    expect(state.visible).toBe(true);

    // Leaving without re-entering closes after closeDelayMs
    state.onMouseLeave();
    vi.advanceTimersByTime(100);
    expect(state.visible).toBe(false);
    state.cleanup();
  });
});
