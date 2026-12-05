import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: 'eval/cyrillic-gemini4',
  test: {
    include: ['research-contract.test.mjs', 'v2/v2-contract.test.mjs'],
    environment: 'node',
  },
});
