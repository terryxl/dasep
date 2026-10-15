/**
 * useApprovalPendings —— 当前会话挂起的授权问答（P1-C）。
 *
 * 与 PermissionAskBar 的职责区分：PermissionAskBar 负责「输入框上方兜底弹条」（自带轮询 +
 * 日志），本 hook 只供**工具卡片内嵌审批按钮**消费（callId 优先精确匹配、toolName 兜底）
 * ——两者读同一 RPC、幂等，双轮询成本低（approvalPending 是轻量 list 调用）。
 *
 * 语义：B0 已落地，`ApprovalAskView.callId` 由 `host/dasep-approval.ts` 从 `approval/request`
 * 的 `req.callId` 透传并写入 pending（`dasep-common/src/types/approval-store.ts`）。卡片内审批
 * 因此能**精确锚定**到对应 ToolCard（`ExecutionBlock` 按 callId 匹配，ToolCard 带
 * `data-tool-callid`）；callId 缺失的旧来源 / 沙箱提权退而求其次按 `toolName` 近似匹配。
 * PermissionAskBar 兜底保证卡片不在视口时审批仍可达。
 */
import { useEffect, useState } from "react";
import type { ApprovalAskView } from "dasep-common";
import type { RpcClient } from "../services/client";

/** 轮询间隔（ms）。 */
const POLL_MS = 1000;

/**
 * @param rpc - 组合 RPC 客户端（与 metaRpc 同源；调用方传入稳定实例）。
 * @param sessionId - 当前会话 id（null=切走，停止轮询并清空）。
 * @returns 当前挂起的审批列表（引用仅在内容变化时更新 → 下游 memo 有效）。
 */
export function useApprovalPendings(
  rpc: RpcClient,
  sessionId: string | null,
): readonly ApprovalAskView[] {
  const [asks, setAsks] = useState<readonly ApprovalAskView[]>([]);
  useEffect(() => {
    if (!sessionId) {
      setAsks([]);
      return;
    }
    let alive = true;
    const poll = async () => {
      if (!alive) return;
      try {
        const list = await rpc.approvalPending(sessionId);
        if (!alive) return;
        // 引用仅在内容变化时更新（按 id 比较），避免每次轮询都重建列表导致卡片白重渲染。
        setAsks((prev) => {
          if (prev.length === list.length && prev.every((a, i) => a.id === list[i]?.id)) {
            return prev;
          }
          return list;
        });
      } catch {
        // 通道瞬断：保持现状，下一轮再试。
      }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), POLL_MS);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [rpc, sessionId]);
  return asks;
}
