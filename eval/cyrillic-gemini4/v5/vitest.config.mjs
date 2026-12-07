import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: 'eval/cyrillic-gemini4/v5',
  test: { include: ['**/*.test.mjs'], environment: 'node', testTimeout: 60_000 },
});
