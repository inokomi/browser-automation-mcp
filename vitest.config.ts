import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    // Browser integration tests launch real Chromium; give them room.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // Run files one at a time. Several Chromium instances starting simultaneously can
    // stall first navigations for 15s+ on some machines (observed on Windows with
    // endpoint security), which makes timing-based assertions flaky.
    fileParallelism: false,
  },
});
