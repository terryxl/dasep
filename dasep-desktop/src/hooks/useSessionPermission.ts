/**
 * useSessionPermission —— 读/切当前会话的沙箱权限档。
 *
 * 读：`session/projections` 基线里的 `permissions` 投影（permission-presets 注册，
 * state = {preset, sandbox, approval, seeded}），取 `sandbox`。读不到时回退 null，
 * 由按钮显示通用标签，不阻塞交互。
 *
 * 写：`commands/execute(agentId, '/permission <preset>')`——permission-presets 的
 * 预设名恰好就是三档 mode 名（read-only / workspace-write / danger-full-access），
 * 见 base bundle cordis.patch.yml。该 RPC 不把命令发给模型，切档即落 session 事件、
 * 可回放、持久化。
 */

import { useCallback, useEffect, useState } from 'react'
import { createRpcClient } from '../services/client.ts'
import type { SandboxMode } from '../components/chat/PermissionPicker.tsx'

const MODES: readonly SandboxMode[] = ['read-only', 'workspace-write', 'danger-full-access']
/** 部署默认档（preset-dasep.yml sandbox-policy.mode）：新会话无 override 时即此档。 */
const DEFAULT_MODE: SandboxMode = 'workspace-write'

/** 在一段未知投影 JSON 里递归找一个合法的 sandbox 档字符串。 */
function findSandbox(value: unknown, depth = 0): SandboxMode | null {
  if (depth > 6 || value === null || typeof value !== 'object') return null
  const rec = value as Record<string, unknown>
  if (typeof rec.sandbox === 'string' && (MODES as readonly string[]).includes(rec.sandbox)) {
    return rec.sandbox as SandboxMode
  }
  for (const v of Object.values(rec)) {
    const hit = findSandbox(v, depth + 1)
    if (hit) return hit
  }
  return null
}

export function useSessionPermission(sessionId?: string | null) {
  // 默认即部署档「可写」：新会话/读不到 override 时按钮就显示可写。
  const [mode, setModeState] = useState<SandboxMode>(DEFAULT_MODE)
  const [switching, setSwitching] = useState(false)

  const refresh = useCallback(async () => {
    if (!sessionId) {
      setModeState(DEFAULT_MODE)
      return
    }
    try {
      const rpc = createRpcClient()
      const proj = await rpc.projections({ sessionId })
      // 投影里没有显式 sandbox（新会话还没切过档）= 走部署默认「可写」。
      const m = findSandbox(proj) ?? DEFAULT_MODE
      setModeState(m)
      // 推到 Node 侧：skill-guard 的 tools/pre-execute 瀑布按此档归一化 escalation 参数。
      rpc.setSandboxMode(m).catch(() => {})
    } catch {
      // 读档失败不打断用户：按钮停在上次/默认显示
    }
  }, [sessionId])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const setMode = useCallback(
    async (next: SandboxMode) => {
      if (switching) return
      // 乐观更新：先把选中态切过来（浮层不关，用户能看到单选已落到该项）。
      setModeState(next)
      if (!sessionId) return
      setSwitching(true)
      try {
        const rpc = createRpcClient()
        // 先推 Node 侧再发命令，保证下一次工具调用就是新档（命令本身也会落投影）。
        rpc.setSandboxMode(next).catch(() => {})
        await rpc.executeCommand(sessionId, `/permission ${next}`)
      } catch {
        // 切档 RPC 失败（如 /permission 命令未挂载）：本地选中已生效，留待后端补挂。
      } finally {
        setSwitching(false)
      }
    },
    [sessionId, switching],
  )

  return { mode, setMode, switching, refresh }
}
