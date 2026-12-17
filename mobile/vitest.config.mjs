import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { uptransVitestPlugin } from '../scripts/uptrans-vitest-plugin.mjs';

export default defineConfig({
  plugins: [uptransVitestPlugin(), react()],
  test: {
    environment: 'jsdom',
    testTimeout: 90000,
    setupFiles: ['./test/setup.ts'],
    include: ['test/**/*.test.{ts,tsx,js,jsx,mjs}'],
    coverage: {
      provider: 'v8',
      extension: ['.up', '.upx'],
      reporter: ['text', 'json-summary'],
      include: ['src/**/*.{up,upx}'],
      exclude: ['src/main.upx'],
      thresholds: {
        lines: 85,
        functions: 85,
        branches: 75,
        statements: 85
      }
    }
  }
});
