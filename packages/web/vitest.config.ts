import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [sveltekit({ alias: { $lib: 'src/lib' } })],
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'e2e/bombadil/*.test.ts'],
    globals: false,
  },
});
