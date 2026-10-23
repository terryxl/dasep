/**
 * 连接器日志器解析 —— 唯一入口。
 *
 * ★ 为什么**不能**直读 `ctx.dasepLogger`：
 *   该服务只在 **host MiniContext（dasep-host）** 被 provide；而本插件的桥
 *   （`host/dasep-connector-bridge.ts`）挂在 **DSH profile**，那里 `ctx.dasepLogger`
 *   从未被 provide —— cordis 对「未 inject 直读属性」会直接抛
 *   `cannot get property "dasepLogger" without inject`。
 *   **在 `apply()` 里抛 = 整个插件装配失败**（真机实测 2026-10-15：桥
 *   `2 entries did not activate`，`registerConnectorTools` 整条没跑、工具没注册）。
 *
 *   这是 DASEP 既有约定（见 `host/dasep-session-delete.ts` 等注释："DSH 里 ctx.dasepLogger
 *   未被 provide，取顶层会缓存 console 兜底"），其他 host 桥均以「惰性取用 + 兜底」规避。
 *
 * 取用顺序：注入的 `ctx.dasepLogger`（host 侧，scope 已含 pluginId）
 *   → `getDefaultLogger(scope)`（dasep-common 的进程级默认 logger：
 *     host 已 `initDefaultLogger()` 则落盘，DSH 侧回落 console）。
 */

import { getDefaultLogger, type DasepContext, type ILogger } from '@dasep-ai/common'

/** 日志 scope（与插件 id 对齐）。 */
const SCOPE = 'dasep-connector-core'

/**
 * 解析本插件可用的日志器（永不抛）。
 * @param ctx - DASEP 插件上下文；缺省时直接回落默认 logger（便于单测 / 工具函数复用）。
 */
export function resolveConnectorLogger(ctx?: DasepContext): ILogger {
  if (ctx !== undefined) {
    try {
      const injected = ctx.dasepLogger
      if (injected !== undefined) return injected
    } catch {
      // 未 inject：cordis 属性访问抛错 —— 静默降级到进程级默认 logger。
    }
  }
  return getDefaultLogger(SCOPE)
}
