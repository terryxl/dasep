/**
 * `@dasep-ai/common/runtime` 子路径入口（Node 端专用）。
 *
 * ★ 不从 src/index.ts 的 `export *` 暴露：node-io.ts 依赖 node:fs / node:child_process，
 *   进根入口会污染 index.browser.ts 的浏览器包。
 * 真源与口径见 docs/dasep/runtime-dependencies.zh.md。
 */
export * from './types.ts'
export * from './manifest.ts'
export * from './resolve.ts'
export * from './node-io.ts'
