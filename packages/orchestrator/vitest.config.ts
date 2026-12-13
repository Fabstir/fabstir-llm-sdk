import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    setupFiles: ['./test/setup.ts'],
    testTimeout: 10000,
    // opencode-kit: the plugin's own node:test suite, run by test/opencode/opencode-host-summary.test.ts (0.10.4)
    exclude: ['**/node_modules/**', '**/dist/**', '**/*.bak/**', '**/src.bak/**', '**/test.bak/**', 'opencode-kit/**'],
  },
});
