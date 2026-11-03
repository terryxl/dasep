/**
 * taskRerun —— T10「失败 / 中断任务重跑」的一次性交接通道（模块级单例 + 订阅）。
 *
 * ★ 为什么**不是**在 host 桥上加一个 `rerun` 方法：
 *   ① `JobView` **不带原始调用参数**（vendor `jobs/jobs/src/view.ts` 只有 `id/kind/label/
 *      status/progress/detail/output`，`label` 对 bash 是命令原文、对 subagent 是委派描述）
 *      ⇒ host 侧拿不到可重放的完整入参，所谓"按原样重放"根本无从实现；
 *   ② 就算拿得到，由 host 直接重起 shell / 重新 spawn 子 agent 会**绕过 DSH 的权限门**
 *      （`sandbox_permissions`、dasep-skill-guard 的只读档硬拦都在工具调用链上）
 *      ⇒ 这是安全回归，不能做。
 *   ∴ 重跑只能**交回会话**，让模型走正常的工具调用链路 —— 权限、审批、幂等键（T7）、
 *      并发闸门（T5）全部照常在位。
 *
 * ★ 为什么**不"点了就跑"**（不做乐观自动发送）：
 *   ① 重跑会真实消耗 token，且**可能重复副作用**：T7 的幂等键是**工具层**的
 *      （`connector-core/src/resilience/idempotency.ts`），job 层拿不到它，
 *      本客户端无从判断某条命令是否幂等；
 *   ② 文档 §4.6 原话是「走幂等键，安全重放（**仅对"无业务副作用"或"幂等键完备"的任务
 *      开放；否则提示风险**）」—— 判定不成立时唯一诚实的做法是**把决定权交回人**。
 *   ∴ 本模块的产物是「**切到该会话 + 把重跑请求填进输入框**」，用户过目后可改再发。
 *      代价：比"一键直发"多按一次回车；收益：不会因为一个按钮就重复扣款/重复发请求。
 *
 * 消费方：`pages/Chat.tsx`（切到该会话后取走文本填进 Composer，并聚焦）。
 */

import { useSyncExternalStore } from "react";
import { getDefaultLogger } from "@dasep-ai/common";

const log = getDefaultLogger("dasep-ui.task-rerun");

/** 请求的存活时长：超过就没收 —— 避免"很久以后切过去突然冒出一段文字"。 */
const TTL_MS = 60_000;

export interface PendingRerun {
  /** 目标会话全键（`session-<uuid>`）。 */
  readonly sessionId: string;
  /** 已合成好的重跑请求正文（用户可编辑后再发）。 */
  readonly text: string;
  /** 发起时刻（惰性判 TTL，不靠定时器）。 */
  readonly at: number;
}

let pending: PendingRerun | null = null;
let revision = 0;
const listeners = new Set<() => void>();

function emit(): void {
  revision += 1;
  listeners.forEach((l) => l());
}

/** 惰性过期：读到超时的请求就作废（返回 null）。 */
function live(): PendingRerun | null {
  if (pending === null) return null;
  if (Date.now() - pending.at > TTL_MS) {
    pending = null;
    return null;
  }
  return pending;
}

/**
 * 登记一次重跑请求（面板点「重跑」时调用）。
 * 不切会话、不发请求 —— 切会话由 App 的 `onOpenChat` 负责，本模块只管交接文本。
 */
export function requestRerun(sessionId: string, text: string): void {
  pending = { sessionId, text, at: Date.now() };
  log.info("登记失败任务重跑请求", {
    op: "rerun",
    where: "store/taskRerun.ts#requestRerun",
    fields: { sessionId, textLen: text.length },
  });
  emit();
}

/** 取走并清空（Chat 填进输入框后调用；重复调用安全）。 */
export function consumeRerun(): void {
  if (pending === null) return;
  pending = null;
  log.debug("消费失败任务重跑请求", {
    op: "consume",
    where: "store/taskRerun.ts#consumeRerun",
    fields: {},
  });
  emit();
}

/** 订阅回调 / 快照取值都在模块级定义：引用稳定，避免每次渲染重订阅。 */
function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
  };
}

function getRevision(): number {
  return revision;
}

/** Hook：订阅当前挂起的重跑请求（Chat 用它决定何时填充输入框）。 */
export function useRerunRequest(): PendingRerun | null {
  // revision 只作重渲染触发器，真正的值走 live()（含惰性过期判定）。
  useSyncExternalStore(subscribe, getRevision);
  return live();
}

/** 合成重跑正文所需的最小信息（由调用方从 job / 孤儿条目里摘）。 */
export interface RerunSource {
  readonly kind: string;
  /** job 的 label：bash 是命令原文、subagent 是委派描述（vendor 定义，不是我们编的）。 */
  readonly label: string;
  status: string;
  /** 终止原因（`exit code: 3` 之类），有就带上。 */
  readonly detail?: string;
  /** 是 T4 对账出来的孤儿（重启丢失，实际从未跑完）。 */
  readonly orphaned?: boolean;
}

/**
 * 合成重跑请求正文。
 *
 * 原则：**只陈述事实、不编造上下文**。job 只有 label 可用，所以正文里就只给 label；
 * 不试图"猜"用户当初想干什么。并且明确给模型一个**不执行**的出口（副作用风险），
 * 这是文档「否则提示风险」在提示词层的落法。
 */
export function buildRerunText(src: RerunSource): string {
  const statusLine = src.orphaned
    ? "orphaned（进程重启丢失，实际没跑完）"
    : src.detail
      ? `${src.status}（${src.detail}）`
      : src.status;
  return [
    "【重跑请求】上一个后台任务没有跑完，请重新执行一次。",
    "",
    `- 类型：${src.kind}`,
    `- 任务：${src.label}`,
    `- 上次状态：${statusLine}`,
    "",
    "如果这个任务已经不需要了，或者重跑会造成重复副作用（重复写入 / 重复提交 / 重复计费），",
    "请直接说明原因，不要执行。",
  ].join("\n");
}
