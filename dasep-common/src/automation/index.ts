/**
 * 自动化领域契约与翻译逻辑（dasep-common）——前后端共用。
 * 只做再导出；具体实现在各子模块。
 */
export * from './automation-schema.ts'
export * from './automation-prompt.ts'
// 频率 → 下次触发时刻的纯计算（automation 与 employee Routine 共用同一口径）。
export * from './schedule-next-run.ts'
