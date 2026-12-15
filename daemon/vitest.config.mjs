import { defineConfig } from 'vitest/config';
import { uptransVitestPlugin } from '../scripts/uptrans-vitest-plugin.mjs';

export default defineConfig({
  plugins: [uptransVitestPlugin()],
  test: {
    environment: 'node',
    testTimeout: 15000,
    include: ['test/**/*.test.{ts,js,mjs}'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary'],
      include: ['src/**/*.up'],
      exclude: ['src/index.up', 'src/cli/provision.up'],
      thresholds: {
        lines: 85,
        functions: 85,
        branches: 80,
        statements: 85
      }
    }
  }
});
