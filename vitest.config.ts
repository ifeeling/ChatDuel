import { defineConfig } from 'vitest/config'

// 测试配置独立于 vite.config.ts：
// 单元测试在 jsdom 下运行，不需要 @crxjs/vite-plugin；保留在 vite.config.ts 中会触发
// Vite 多次合并配置，导致 test.reporters 被拼接 4 份而重复打印 4 遍。
export default defineConfig({
  resolve: {
    preserveSymlinks: true,
  },
  test: {
    globals: true,
    environment: 'jsdom',
    reporters: Boolean(process.stdout.isTTY) && process.env.TERM !== 'dumb' && !process.env.CI
      ? ['default']
      : ['basic'],
    exclude: ['tests/e2e/**', 'node_modules/**'],
  },
})
