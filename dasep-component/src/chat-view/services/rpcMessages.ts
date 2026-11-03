/**
 * DSH RPC 错误码 → 稳定中文文案（并发 / 多进程冲突类）。
 *
 * 背景：DSH unary RPC 失败会抛 `DshRpcError`（含 `code` / `details`，见 `rpc.ts`）。
 * 其中「多开 DSH 进程读写同一 home」时，同一会话会被 `session.lock` 挡成
 * `session/writer-held`（vendor：`api/session-controller/src/agent.ts:219`、`commands.ts:547`）。
 * 若把底层错误码 / 英文 message 直接吐给用户，会被误读成「网络或配置出错」，
 * 排查方向完全跑偏。本模块只把**已知且用户可行动**的码转成中文；
 * 未命中返回 `null`，交调用方按原逻辑兜底（保留原始信息，便于排查）。
 *
 * 码来源（vendor：`RemoteError<'session/not-found' | 'session/agent-busy'
 * | 'session/writer-held' | 'gateway/internal'>`，
 * 见 `api/session-controller/src/agent.ts:61`、`types.ts:213`）。
 *
 * ★ 与前端闸门（`store/gateAdmission.ts`）的分工：闸门只约束**本客户端**的并发，
 * 跨进程的写冲突它挡不住 —— 这条路径正是给「闸门之外」的冲突兜底文案。
 */

import { getDefaultLogger } from '@dasep-ai/common'

const log = getDefaultLogger('dasep-ui.rpc-messages')

/** DshRpcError 的结构化最小面：只按约定读 `code`，不 import（避免耦合）。 */
function codeOf(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && code !== "" ? code : null;
}

/**
 * 把已知 DSH RPC 错误码映射为可读中文。
 * @param error - 任意抛出值（`DshRpcError` 才有 `code`）。
 * @returns 命中时返回中文文案；未命中 / 非 RPC 错误返回 `null`（调用方兜底）。
 */
export function describeRpcError(error: unknown): string | null {
  const code = codeOf(error)
  let text: string | null = null
  switch (code) {
    // 同一会话的写租约被另一个 DSH 实例持有（多开进程 / 共用同一 home）。
    case "session/writer-held":
      text = "该会话正被另一个 DSH 实例占用（可能有另一个窗口正在写同一会话）。请关闭其他实例，或换一个会话后重试";
      break
    // 该会话已有正在运行的回合（通常是另一个窗口在跑）。
    case "session/agent-busy":
      text = "该会话正忙（可能已在其他窗口运行中），请稍后再试";
      break
    case "session/not-found":
      text = "会话不存在或已被删除";
      break
    case "gateway/internal":
      text = "DSH 后端内部错误，请稍后重试";
      break
    default:
      text = null
  }
  if (text) {
    log.debug("已知 RPC 错误码映射为中文", {
      op: "map-error",
      where: "services/rpcMessages.ts#describeRpcError",
      fields: { code, text },
    })
  }
  return text
}
