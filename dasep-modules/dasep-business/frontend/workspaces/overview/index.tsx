/**
 * 全域数映 workspace（biz.overview）。
 *
 * 桌面原 `pages/reflect/Reflect.tsx` 原样迁移（UI + mock 全量搬运，见同目录
 * data/ / components/ / ReflectPage.tsx）。
 *
 * 宿主能力接入点（走 dasep-component 通用宿主桥 `getBusinessHost()`，桌面 App 已
 * `registerBusinessHost` 注入真实实现）：
 * - `onOpenChat`：引用提问跳聊天会话 —— 经 `openChat`（回当前会话 / 新建），**已打通**；
 * - 业务表 RPC（`services/client.ts` 现为 mock 占位，tableQuery 空结果 fallback 本地 fixture）；
 * - Tauri 导出另存（`@tauri-apps/api` invoke）—— 属宿主协议范畴。
 */
import ReflectPage from './ReflectPage.tsx'
import { getBusinessHost } from "@dasep-ai/component"

export default function Overview() {
  // 模块 ↔ 聊天输入框互动：走通用宿主桥（桌面注入 openChat + currentSessionId）。
  // ★ openChat 必须在**点击时**动态 getBusinessHost()：桌面 App 的 registerBusinessHost 是
  //   useEffect（commit 后才注入），渲染时捕获 rpc 会拿到 fallback 空实现（openChat:()=>{}）→ 点了没反应。
  const onOpenChat = (sessionId?: string) => {
    const rpc = getBusinessHost().rpc
    const current = typeof rpc.currentSessionId === "function" ? rpc.currentSessionId() : null
    rpc.openChat(sessionId ?? current ?? undefined)
  }
  // currentChatSession 仅供 ReflectPage「从聊天跳过来回原会话」的展示口径；onOpenChat 内部会动态取最新会话。
  const host = getBusinessHost()
  const rpc = host.rpc
  const currentChatSession = typeof rpc.currentSessionId === "function" ? rpc.currentSessionId() : null
  return (
    <ReflectPage
      onOpenChat={onOpenChat}
      currentChatSession={currentChatSession}
    />
  )
}
