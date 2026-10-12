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

/** 写当前档（渲染进程切档时经 RPC 调用）。 */
export function setSandboxMode(mode: string): SandboxMode {
  if ((MODES as readonly string[]).includes(mode)) {
    current = mode as SandboxMode
  }
  return current
}

/** 读当前档（skill-guard 的 modeProvider 调）。 */
export function getSandboxMode(): SandboxMode {
  return current
}
