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
import type { ApprovalAskView } from "dasep-common";
import type { RpcClient } from "../services/client";
import { errorFields, uiLogger } from "../services/log";

const log = uiLogger("dasep-ui.approval-pending");

let pendingAsks: readonly ApprovalAskView[] = [];
let rpcRef: RpcClient | null = null;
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

/** 写入最新 pending 列表（由 PermissionAskBar 轮询后调用）。 */
export function setPendingAsks(list: readonly ApprovalAskView[]): void {
  pendingAsks = list;
  emit();
}

/** 读取当前 pending 列表（快照）。 */
export function getPendingAsks(): readonly ApprovalAskView[] {
  return pendingAsks;
}

/**
 * 按 callId 取匹配的 ask（供 ToolCard 锚定）。
 * callId 无效 / 无匹配 → null。返回的是 store 内缓存对象的稳定引用，供 useSyncExternalStore 比较。
 */
export function getAskByCallId(callId: string | null): ApprovalAskView | null {
  if (!callId) return null;
  return pendingAsks.find((a) => a.callId === callId) ?? null;
}

/** 统一发起授权回应（允许/禁止）；rpc 未注入或失败返回 null。 */
export async function respondApproval(
  id: string,
  allow: boolean,
): Promise<{ ok?: boolean; consumed?: boolean; error?: string } | null> {
  if (!rpcRef) return null;
  log.info(allow ? "卡片内点击「允许」" : "卡片内点击「禁止操作」", {
    op: allow ? "grant" : "reject",
    where: "store/approvalPendingStore#respondApproval",
    fields: { id, allow },
  });
  try {
    const res = await rpcRef.approvalRespond(id, allow);
    log.info(allow ? "允许回应已提交" : "禁止回应已提交", {
      op: "respond-done",
      where: "store/approvalPendingStore#respondApproval",
      fields: { id, allow, ok: res?.ok, consumed: res?.consumed },
    });
    return res;
  } catch (err) {
    log.warn("卡片内回应授权失败", {
      op: "respond",
      where: "store/approvalPendingStore#respondApproval",
      fields: errorFields(err, { id }),
    });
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
