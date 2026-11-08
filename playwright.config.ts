/**
 * Playwright 配置 —— 只跑 e2e/ 下的 UI 端到端回归。
 *
 * 环境不在这里起：`pnpm dev:all` 负责拉起宿主 + DSH(18818) + 桌面壳，页面在 Vite 1420。
 * 因此本配置不配 `webServer`，直接用已运行的 http://localhost:1420。
 * 浏览器用**系统 Chrome**（channel: 'chrome'），避免再下载一份 chromium。
 */
import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.e2e.ts',
  // 数字员工向导含真实落库 + 开单聊会话，单条用例给足时间
  timeout: 150_000,
  expect: { timeout: 15_000 },
  // 同一份本地库 / 同一套 UI 状态，串行跑
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [
    ['list'],
    ['html', { outputFolder: 'artifacts/playwright-report', open: 'never' }],
  ],
  use: {
    baseURL: process.env.DASEP_BASE_URL ?? 'http://localhost:1420',
    channel: 'chrome',
    viewport: { width: 1600, height: 900 },
    locale: 'zh-CN',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
  },
})
