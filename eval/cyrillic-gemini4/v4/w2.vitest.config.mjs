import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: 'eval/cyrillic-gemini4/v4',
  test: { include: ['w2-*.test.mjs'], environment: 'node', testTimeout: 60_000 },
});
