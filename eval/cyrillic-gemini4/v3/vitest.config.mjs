import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: 'eval/cyrillic-gemini4/v3',
  test: {
    include: ['v3-contract.test.mjs'],
    environment: 'node',
  },
});
