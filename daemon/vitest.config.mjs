import { defineConfig } from 'vitest/config';
import { uptransVitestPlugin } from '../scripts/uptrans-vitest-plugin.mjs';

export default defineConfig({
  plugins: [uptransVitestPlugin()],
  test: {
    environment: 'node',
    testTimeout: 30000,
    include: ['test/**/*.test.{ts,js,mjs}'],
    coverage: {
      provider: 'v8',
      extension: ['.up', '.upx'],
      reporter: ['text', 'json-summary'],
      include: ['src/**/*.up'],
      exclude: ['src/index.up', 'src/cli/provision.up', 'src/cli/bind-codex.up', 'src/cli/import-codex.up'],
      thresholds: {
        lines: 95,
        functions: 85,
        branches: 72,
        statements: 95
      }
    }
  }
});
