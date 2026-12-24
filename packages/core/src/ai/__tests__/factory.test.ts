import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createAiProvider, createInteractiveAiProvider } from '../providers/factory.js';

// Mock the actual provider module to avoid requiring real SDK installation
vi.mock('../providers/openai.js', () => ({
  OpenAiProvider: {
    create: vi.fn().mockResolvedValue({
      provider: 'openai',
      extract: vi.fn(),
    }),
  },
}));

describe('createAiProvider', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('passes maxRetries to provider constructor', async () => {
    const { OpenAiProvider } = await import('../providers/openai.js');
    await createAiProvider('sk-test-key', 'gpt-5.4-mini', { maxRetries: 5 });
    expect(OpenAiProvider.create).toHaveBeenCalledWith('sk-test-key', 'gpt-5.4-mini', {
      maxRetries: 5,
    });
  });
});

describe('createInteractiveAiProvider', () => {
  it.each([
    [10, 2],
    [1, 1],
    [0, 0],
  ])(
    'caps configured retries %s at %s and uses interactive timeout',
    async (configured, expected) => {
      const { OpenAiProvider } = await import('../providers/openai.js');
      const provider = await createInteractiveAiProvider('test-api-key', 'test-model', {
        maxRetries: configured,
      });
      expect(provider.provider).toBe('openai');
      expect(OpenAiProvider.create).toHaveBeenLastCalledWith('test-api-key', 'test-model', {
        maxRetries: expected,
        timeoutMs: 60_000,
      });
    },
  );

  it('preserves an explicit timeoutMs override for interactive requests', async () => {
    const { OpenAiProvider } = await import('../providers/openai.js');
    await createInteractiveAiProvider('test-api-key', 'test-model', {
      maxRetries: 1,
      timeoutMs: 120_000,
    });
    expect(OpenAiProvider.create).toHaveBeenLastCalledWith('test-api-key', 'test-model', {
      maxRetries: 1,
      timeoutMs: 120_000,
    });
  });
});
