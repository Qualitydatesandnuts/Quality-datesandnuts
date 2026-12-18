import { defineConfig } from 'vitest/config';

// API / backend / database tests. They start the real server against the
// throwaway qdn_test database (see tests/support/), never the live one.
export default defineConfig({
  test: {
    include: ['tests/api/**/*.test.mjs', 'tests/unit/**/*.test.mjs'],
    globalSetup: ['tests/support/vitest-global-setup.mjs'],
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 60_000,
  },
});
