import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['shared/test/**/*.test.ts', 'extension/test/**/*.test.ts'],
  },
});
