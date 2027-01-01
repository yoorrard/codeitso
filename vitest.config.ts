// 단위 시험 설정. 화면 흐름 시험(tests/e2e/)은 Playwright가 따로 돌린다.
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    exclude: ['tests/e2e/**', 'node_modules/**'],
    environment: 'node',
    // 실제 자료 시험은 상품 수만큼 오래 걸린다. 기본 5초로 두면 상품이 늘어난 어느 날 매일 갱신이 여기서 멈춘다 (D167)
    testTimeout: 60_000,
    hookTimeout: 60_000,
    coverage: {
      provider: 'v8',
      include: ['src/lib/catalog/**/*.ts'],
      reporter: ['text-summary', 'text', 'html'],
      reportsDirectory: 'coverage',
    },
  },
});
