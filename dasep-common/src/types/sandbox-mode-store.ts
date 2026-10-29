/**
 * 进程内「沙箱权限档」共享 store —— **默认档 + 会话级档**（2026-10-29 从进程级单值改成按会话）。
 *
 * ## 为什么必须按会话
 * 旧实现只有一个 `current` 变量，注释写着「当前会话沙箱权限档」，实际是**全进程一个值**：
 * 任何一个窗口（或任何数字员工）切到「完全控制」，所有会话一起放开。后果两条：
 *   1. 数字员工之间没有权限隔离 —— 员工 A 切档 = 员工 B 也放开（`dasep_employee.sandbox_mode`
 *      这个 per-employee 字段此前完全没有消费点，因为 store 根本装不下「按员工」）；
 *   2. 真人在会话 A 选「只读」，会话 B 的模型也被降权（反之亦然）。
 * 现在：`sessionId → mode` 各存一份，没有记录的会话回落到**默认档**（部署/user 默认）。
 *
 * ## 两条腿（数据流）
 *   渲染进程切档 → RPC `dasep/sandbox/setMode`（带 sessionId）→ 写本模块
 *     → skill-guard 的 modeProvider / dasep-prompt / dasep-auto-tool-profile 按 sessionId 读
 *   员工会话建会话时 → `setSandboxMode(employee.sandboxMode, dshSessionId)` → 该员工独立成档
 *
 * ## 无 sessionId 的调用方（保留兼容）
 * `getSandboxMode()` / `setSandboxMode(mode)` 的 sessionId 是可选的：不传 = 读/写**默认档**。
 * 这不是「故意留后门」，而是三种真实场景：
 *   - 设置页写「默认操作权限」；
 *   - 首条提问前会话还没建（没有 sessionId 可挂）；
 *   - 装配期（assemble 拿不到 agent）只能按默认档兜底。
 */

export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'

const MODES: readonly SandboxMode[] = ['read-only', 'workspace-write', 'danger-full-access']

/** 部署默认档（preset-dasep.yml sandbox-policy.mode）。 */
export const DEFAULT_SANDBOX_MODE: SandboxMode = 'workspace-write'

/** 无会话级记录时的回落档（= 用户「默认操作权限」/部署档）。 */
let defaultMode: SandboxMode = DEFAULT_SANDBOX_MODE

/** 会话级档（sessionId → mode）。条目在会话切档时写入；无记录 = 回落默认档。 */
const bySession = new Map<string, SandboxMode>()

/** 档位变化的订阅者（同进程）。 */
export type SandboxModeListener = (mode: SandboxMode, sessionId?: string) => void

const listeners = new Set<SandboxModeListener>()

/** sessionId 归一化：非字符串/空白 → undefined（等价于「默认档」）。 */
function normalizeSessionId(sessionId: string | undefined | null): string | undefined {
  return typeof sessionId === 'string' && sessionId.trim() !== '' ? sessionId.trim() : undefined
}

/**
 * 订阅档位变化，返回退订函数。
 *
 * 用途：`hide` 决策要求「切档后模型立刻看不到该档隐藏的工具」——`dasep-skill-guard`
 * 的 tool-hiding 段据此重建各 agent 的 `tools.restrict({deny})` 限制。
 * 回调第二参 `sessionId`：有值 = 某个会话切了档（只需重算该会话）；undefined = 默认档变了
 * （所有没有自身档记录的会话都要重算）。
 * listener 抛异常**不会**打断其它 listener，也不影响 {@link setSandboxMode} 返回值。
 */
export function subscribeSandboxMode(listener: SandboxModeListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * 写档（渲染进程切档 / 员工会话装配时经 RPC 或模块内调用）。
 *
 * @param sessionId 有值 → 只改这个会话；不传 → 改默认档（影响所有「没有自身档」的会话）。
 * @returns 实际生效的档（非法 mode → 原值不变）。
 */
export function setSandboxMode(mode: string, sessionId?: string): SandboxMode {
  const sid = normalizeSessionId(sessionId)
  const prev = sid === undefined ? defaultMode : (bySession.get(sid) ?? defaultMode)
  const next = (MODES as readonly string[]).includes(mode) ? (mode as SandboxMode) : prev
  if (sid === undefined) {
    defaultMode = next
  } else {
    bySession.set(sid, next)
  }
  if (next !== prev) {
    for (const listener of listeners) {
      try {
        listener(next, sid)
      } catch {
        // 单个订阅者出错不影响切档本身（切档结果已写入 store）。
      }
    }
  }
  return next
}

/**
 * 读档。
 * @param sessionId 有值且该会话切过档 → 会话档；否则（含不传）→ 默认档。
 */
export function getSandboxMode(sessionId?: string): SandboxMode {
  const sid = normalizeSessionId(sessionId)
  if (sid === undefined) return defaultMode
  return bySession.get(sid) ?? defaultMode
}

/**
 * 丢弃某个会话的档记录（会话关闭/销毁时调；之后该会话回落默认档）。
 *
 * 不主动通知 listener：调用时机是会话消亡，agent 已随之销毁，重算工具集没有意义。
 */
export function clearSessionSandboxMode(sessionId: string): void {
  const sid = normalizeSessionId(sessionId)
  if (sid !== undefined) bySession.delete(sid)
}

/** 当前有独立档记录的会话数（自检/日志用；不含回落默认档的会话）。 */
export function sessionSandboxModeCount(): number {
  return bySession.size
}
