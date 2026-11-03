/**
 * dasep-common 浏览器入口（vite/web bundle 专用）。
 *
 * 与 src/index.ts 的差异：**不含 Node 专属模块** ——
 *   - paths/*（getDataRoot / dirOf / getLogRoot 等，依赖 node:os / node:path / node:fs）
 *   - sandbox-policy/*（本机权限矩阵加载/判定，依赖 node:fs / paths）
 * 这两个模块只被 Node 端（host / core / storage / backend）使用，绝不应进入浏览器包。
 * 根入口把它们 `export *` 会让 rollup 强制解析其 node:* 依赖，导致
 * vite build 报 "join is not exported by __vite-browser-external"。
 *
 * 浏览器端从 @dasep-ai/common 拿到的都是契约 / 类型 / 纯函数（浏览器安全）。
 * Node 端如需 paths / sandbox-policy，请走子路径 import：
 *   import { getLogRoot } from '@dasep-ai/common/paths'
 *   import { loadPermissionMatrix } from '@dasep-ai/common/sandbox-policy'
 *
 * 通过 package.json exports["."].browser 启用；Node 端仍走 default 入口（index.ts）。
 */
export * from './types/index.ts'
export * from './dtos/index.ts'
export * from './constants/index.ts'
export * from './utils/index.ts'
export * from './config/index.ts'
export * from './permission-approval/index.ts'
export * from './log/index.ts'
export * from './vector/index.ts'
export * from './doc/index.ts'
export * from './archive/index.ts'
export * from './command/index.ts'
export * from './websocket/index.ts'
export * from './schema/index.ts'
export * from './ui/index.ts'
export * from './network/index.ts'
export * from './module/index.ts'
export * from './rpc/index.ts'
export * from './chat/index.ts'
export * from './long-conversation/index.ts'
export * from './workspace/resolve.ts'
