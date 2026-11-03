/**
 * BusinessHost —— 共享包与宿主（dasep-desktop）之间的「业务能力」注入点（宿主注入模式，
 * 与 workspaceHost 同构）。
 *
 * 为什么需要：dasep-business 等业务模块页面（如全域数映 ReflectPage）需要调用宿主的
 * 跳聊天会话（引用提问 → 跳回聊天窗口）与业务表查询。这些实现属于壳（dasep-desktop 的
 * App.tsx 状态 / 业务 RPC），模块 bundle 不反向 import 壳源码，故由壳在启动时调用
 * registerBusinessHost() 注入真实实现；未注入时 getBusinessHost() 返回空数据兜底
 * （不抛错、仅一次性告警），保证模块在非壳环境也能渲染不崩。
 *
 * 契约：
 *  - openChat(sessionId?)：跳转聊天会话。传入 sessionId = 跳到指定会话；省略 = 新建会话窗口。
 *  - tableQuery(table, params?)：业务表查询（凭证 / 科目余额 / 资产卡片…）。mock 阶段宿主
 *    返回空 rows，模块侧以本地 fixture 兜底；后端业务 RPC 就绪后由宿主转发真实结果。
 */

// ── 注入接口 ────────────────────────────────────────────────────────────────

import { getDefaultLogger } from '@dasep-ai/common'

const log = getDefaultLogger('dasep-ui.business-host')

/** 宿主暴露给业务模块的能力面。 */
export interface BusinessRpc {
  /** 跳转聊天会话；省略 sessionId = 新建会话窗口。 */
  openChat(sessionId?: string): void
  /**
   * 当前会话 id（null = 新建会话窗口态）。
   *
   * 「引用提问」要**回用户刚才那个聊天窗口**，而不是永远新开一个 —— 模块据此拿到
   * 宿主记着的当前会话（缺省 / 未实现 = 不传，由 openChat 新建）。可选：老宿主没实现时
   * 缺省行为 = 新建会话。
   */
  currentSessionId?(): string | null
  /** 业务表查询；mock 阶段返回空 rows（模块以 fixture 兜底）。 */
  tableQuery(table: string, params?: Record<string, unknown>): Promise<{ rows: readonly unknown[] }>
}

/** 壳在启动时注入的宿主能力。 */
export interface BusinessHost {
  rpc: BusinessRpc
}

let host: BusinessHost | null = null
let warned = false

/** 绑定宿主实现（幂等；壳在应用启动处调用，须早于任何业务模块页面渲染）。 */
export function registerBusinessHost(h: BusinessHost): void {
  host = h
  log.info('注册业务能力宿主', {
    op: 'register',
    where: 'hooks/businessHost.ts#registerBusinessHost',
    fields: { capabilities: 'openChat,tableQuery' },
  })
}

/** 取宿主实现；未注入时返回空数据兜底并一次性告警。 */
export function getBusinessHost(): BusinessHost {
  if (host !== null) return host
  if (!warned) {
    warned = true
    log.warn('未注入业务能力，回落空数据兜底', {
      op: 'fallback',
      where: 'hooks/businessHost.ts#getBusinessHost',
      fields: { capabilities: 'openChat,tableQuery' },
    })
  }
  return fallbackHost
}

const fallbackHost: BusinessHost = {
  rpc: {
    openChat: () => {},
    tableQuery: async () => ({ rows: [] }),
  },
}
