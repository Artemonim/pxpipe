import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: 'eval/cyrillic-gemini4/v4',
  test: {
    include: ['w1-contract.test.mjs', 'w1-memory-contract.test.mjs', 'w1-ci-contract.test.mjs', 'w1-stack-contract.test.mjs'],
    environment: 'node',
    testTimeout: 60_000,
  },
});
