/**
 * 进程内「当前会话沙箱权限档」共享 store。
 *
 * 渲染进程（WebView）通过 `useSessionPermission` 知道当前档（read-only / workspace-write /
 * danger-full-access），但 DSH 运行时里的 `tools/pre-execute` 瀑布（dasep-skill-guard）
 * 跑在 Node 侧，拿不到渲染进程的 React state。于是：
 *
 *   渲染进程切档 → RPC `dasep/sandbox/setMode` → 写本模块的内存值
 *   → skill-guard 的 modeProvider 读本模块 → 归一化工具调用 escalation 参数。
 *
 * 单机/未推过时回退部署档 `workspace-write`（与 preset-dasep.yml sandbox-policy.mode 一致）。
 * 同进程单例：DSH 进程内 controller 与 skill-guard 插件共享同一个模块实例。
 */

export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'

const MODES: readonly SandboxMode[] = ['read-only', 'workspace-write', 'danger-full-access']

/** 部署默认档（preset-dasep.yml sandbox-policy.mode）。 */
export const DEFAULT_SANDBOX_MODE: SandboxMode = 'workspace-write'

let current: SandboxMode = DEFAULT_SANDBOX_MODE

/** 档位变化的订阅者（同进程；`hide` 档需要按新档重算「对模型隐藏的工具集」）。 */
const listeners = new Set<(mode: SandboxMode) => void>()

/**
 * 订阅档位变化，返回退订函数。
 *
 * 用途：`hide` 决策要求「切档后模型立刻看不到该档隐藏的工具」——`dasep-skill-guard`
 * 的 tool-hiding 段据此重建 `tools.restrict({deny})` 限制。
 * listener 抛异常**不会**打断其它 listener，也不影响 {@link setSandboxMode} 返回值。
 */
export function subscribeSandboxMode(listener: (mode: SandboxMode) => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 写当前档（渲染进程切档时经 RPC 调用）。档位**真的变了**才通知订阅者。 */
export function setSandboxMode(mode: string): SandboxMode {
  const next = (MODES as readonly string[]).includes(mode) ? (mode as SandboxMode) : current
  const changed = next !== current
  current = next
  if (changed) {
    for (const listener of listeners) {
      try {
        listener(next)
      } catch {
        // 单个订阅者出错不影响切档本身（切档结果已写入 current）。
      }
    }
  }
  return current
}

/** 读当前档（skill-guard 的 modeProvider 调）。 */
export function getSandboxMode(): SandboxMode {
  return current
}
