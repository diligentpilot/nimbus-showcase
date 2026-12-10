import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { exclude: ['**/node_modules/**', 'web/**', 'dist/**'], testTimeout: 120000, hookTimeout: 120000 },
});
