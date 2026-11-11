/**
 * approvalPendingStore —— 把「权限审批挂起列表」提升为全局共享状态，供 ToolCard（按 callId
 * 锚定）与 PermissionAskBar（兜底）同时消费，避免双重轮询与状态不一致。
 *
 * ## 背景（C / 审批锚回工具卡）
 *
 * 此前审批只由输入框上方的 PermissionAskBar 轮询 `approval/pending` 并展示；卡片内按钮已移除。
 * 现改为：审批**锚定到对应 ToolCard**（按 callId），PermissionAskBar 仅兜底「无 callId、无法
 * 锚定到卡片」的 ask（如旧来源 / 仅 toolName 的沙箱提权）。两者需读同一份 pending 列表，
 * 故抽成共享 store。
 *
 * ## 机制
 *
 * 不引入状态库（项目未用 zustand），沿用 toolFocusStore 的最小 pub/sub +
 * `useSyncExternalStore`。`rpc` 由 Chat 页面注入（setApprovalRpc），respond 经 store 统一出口。
 */
import { useSyncExternalStore } from "react";
import { type ApprovalAskView, getDefaultLogger } from '@dasep-ai/common';
import type { RpcClient } from "../services/client";
import { errorFields } from "../services/log"
import { toast } from "@dasep-ai/component";

const log = getDefaultLogger("dasep-ui.approval-pending");

let pendingAsks: readonly ApprovalAskView[] = [];
/** 按会话分组存储（2026-10-16 清单 #7 多会话并发修复）：双/多会话同时执行时，
 *  各会话的 PermissionAskBar 各自轮询 —— 若整表覆盖，后轮询的会话会把前一会话的 ask
 *  从共享 store 里挤掉 → 前一会话的 ToolCard 审批按钮消失。改为按 sessionId 分组合并，
 *  轮询只更新本会话分组，其它会话的 ask 保留。 */
const pendingBySession = new Map<string, readonly ApprovalAskView[]>();
let rpcRef: RpcClient | null = null;
/** 最近回应过的 ask id（C：轮询侧区分「已回应消失」与「超时消失」，避免超时 toast 误报）。 */
const respondedIds = new Set<string>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const l of listeners) {
    try {
      l();
    } catch {
      /* 订阅者抛错不扩散 */
    }
  }
}

/** 订阅 pending 列表变化，返回取消订阅函数。 */
export function subscribeApprovalPending(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Chat 页面初始化时注入 RPC 客户端（用于 respond）。 */
export function setApprovalRpc(rpc: RpcClient | null): void {
  rpcRef = rpc;
}

/** 写入某会话的最新 pending 列表（由 PermissionAskBar 轮询后调用；只更新本会话分组）。 */
export function setPendingAsks(sessionId: string, list: readonly ApprovalAskView[]): void {
  pendingBySession.set(sessionId, list);
  pendingAsks = [...pendingBySession.values()].flat();
  log.debug("更新待审批列表", {
    op: "set",
    where: "store/approvalPendingStore.ts#setPendingAsks",
    fields: { sessionId, count: list.length, total: pendingAsks.length },
  });
  emit();
}

/** 读取当前 pending 列表（快照，全部会话合并）。 */
export function getPendingAsks(): readonly ApprovalAskView[] {
  return pendingAsks;
}

/** 该 ask id 是否已被（本进程任一入口）回应过 —— 超时 toast 用它排除「已回应消失」。 */
export function hasRespondedApproval(id: string): boolean {
  return respondedIds.has(id);
}

/**
 * 按 callId 取匹配的 ask（供 ToolCard 锚定）。
 * callId 无效 / 无匹配 → null。返回的是 store 内缓存对象的稳定引用，供 useSyncExternalStore 比较。
 */
export function getAskByCallId(callId: string | null): ApprovalAskView | null {
  if (!callId) return null;
  return pendingAsks.find((a) => a.callId === callId) ?? null;
}

/**
 * 统一发起授权回应（允许 / 始终允许 / 禁止）；rpc 未注入或失败返回 null。
 *
 * @param sessionId 回应方所属会话（归属校验用）。单会话 UI 必须传自己那条 —— 与
 *   `approval-store#respondApproval` 的归属校验配对，防止 A 会话的授权条批掉 B 会话的请求。
 *   这里**不能**从 pending 缓存反查归属：那样「拿别人的 id 反查出别人的会话」等于没校验。
 * @param remember `'session'` = 授权条第三项「始终允许」：本会话内跨回合记住该矩阵格子。
 *   工具卡的两个按钮不传（老行为：只写回合记忆）。
 */
export async function respondApproval(
  id: string,
  allow: boolean,
  sessionId?: string,
  remember?: 'session',
): Promise<{ ok?: boolean; consumed?: boolean; error?: string; reason?: string } | null> {
  if (!rpcRef) return null;
  respondedIds.add(id);
  log.info(
    allow
      ? remember === "session" ? "卡片内点击「始终允许」" : "卡片内点击「允许」"
      : "卡片内点击「禁止操作」",
    {
      op: remember === "session" ? "grant-session" : allow ? "grant" : "reject",
      where: "store/approvalPendingStore#respondApproval",
      fields: { id, allow, sessionId: sessionId ?? "", remember: remember ?? "turn" },
    },
  );
  try {
    const res = await rpcRef.approvalRespond(id, allow, sessionId, remember);
    // ⚠️ 2026-10-16 卡片路径 consumed 静默修复：consumed=false / ok=false 表示该 ask 已超时、
    // 已回应或从未存在 —— 后端未 settle（模型仍在等授权）。ToolCard 的 onApprove 曾直接丢弃
    // 返回值，「点了没反应」完全无感。现在把「失效提示」下沉进统一出口：卡片与兜底条两条
    // 路径共用，任一路点下去都 toast + warn 留痕（PermissionAskBar 自己的 toast 已移除防双弹）。
    if (res?.consumed === false || res?.ok === false) {
      // 归属不符单独记一条：这不是「失效」，而是**串台**（该 ask 仍挂在别的会话上），
      // 排查多会话授权问题时要能一眼分辨（否则会被当成超时噪音）。
      const mismatch = res?.reason === 'session-mismatch';
      log.warn(
        mismatch
          ? "授权回应被拒：该请求不属于当前会话"
          : allow ? "授权允许未生效（ask 已失效/超时）" : "授权禁止未生效（ask 已失效/超时）",
        {
          op: mismatch ? "respond-session-mismatch" : "respond-stale",
          where: "store/approvalPendingStore#respondApproval",
          fields: { id, allow, sessionId: sessionId ?? "", ok: res?.ok, consumed: res?.consumed, ...(res?.error !== undefined ? { error: res.error } : {}) },
        },
      );
      toast(res?.error ?? "该授权请求已失效（可能已超时），请重新发起操作", { kind: "error" });
    } else {
      log.info(allow ? "允许回应已提交" : "禁止回应已提交", {
        op: "respond-done",
        where: "store/approvalPendingStore#respondApproval",
        fields: { id, allow, ok: res?.ok, consumed: res?.consumed },
      });
    }
    return res;
  } catch (err) {
    log.warn("回应授权失败", {
      op: "respond",
      where: "store/approvalPendingStore#respondApproval",
      fields: errorFields(err, { id }),
    });
    toast("授权回应失败，请重试", { kind: "error" });
    return null;
  }
}

/** 订阅整个 pending 列表（PermissionAskBar 兜底用）。 */
export function usePendingAsks(): readonly ApprovalAskView[] {
  return useSyncExternalStore(subscribeApprovalPending, getPendingAsks, getPendingAsks);
}

/** 订阅「本卡片 callId 对应的 ask」（ToolCard 用）；无匹配返回 null。 */
export function useAskByCallId(callId: string | null): ApprovalAskView | null {
  const get = () => getAskByCallId(callId);
  return useSyncExternalStore(subscribeApprovalPending, get, get);
}
