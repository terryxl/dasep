/**
 * gateAdmission —— T5 并发闸门的**前端准入helper**（聊天发送路径过闸 / 回合结束释放）。
 *
 * 为什么需要这一层：`/api` 的 RPC 拦截器是**单槽位**且已被 api-gateway 占用，DASEP 拿不到
 * RPC 接缝（见 host/task-center/gate.ts 文件头）——所以闸门只能在「发送提问前先过闸」生效。
 * 本模块是**唯一**的过闸入口，`useChatSession.submit` 调它，别在别处再写一套。
 *
 * 三条硬约束（改这个文件前先读）：
 *  1. **闸门不可用时一律放行**。限流是产品策略，绝不能因为它挂了 / DSH 没重启 / 网络抖一下
 *     就把聊天堵死 —— 任何 RPC 异常都返回"已放行"。
 *  2. **排队是等待，不是拒绝**（§4.2 原话）。排队期间用 `renew` 轮询补位（同一个后端方法），
 *     用户可随时取消（`signal`）→ 返回 null，调用方把正文还给输入框。
 *  3. **槽位靠租约自愈**。`granted` 的票必须由 {@link startLeaseRenewal} 续租；
 *     调用方崩了/关标签页 → 120s 后 host 端自动回收并补位，不会永久堵死。
 */

import { createRpcClient, type RpcClient } from "../services/client.ts";
import type { TaskGateTicket } from "../services/types.ts";

/** 排队轮询间隔（ms）：小到用户察觉不到延迟，大到不给本机 RPC 添压力。 */
const POLL_MS = 1500;

/** 在飞租约续期间隔（ms）：必须远小于 host 端 `GATE_LEASE_MS`（120s），容忍多次丢拍。 */
const RENEW_MS = 30_000;

let rpc: RpcClient | null = null;
function client(): RpcClient {
  if (rpc === null) rpc = createRpcClient();
  return rpc;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface AdmissionWaitOptions {
  /** 每次拿到（或刷新）排队位次时回调（1 = 队首），供 UI 显示「前面还有 N 个」。 */
  onPosition?: (position: number) => void;
  /** 取消等待（用户点「取消排队」）。已取消 → acquireSlot 返回 null。 */
  signal?: AbortSignal;
}

/** 过闸结果：`granted` 恒为 true（取消排队走 `null`）。`ticket` 空串 = 闸门关闭（无需释放）。 */
export interface GateAdmission {
  ticket: string;
  granted: true;
}

/** 用户取消排队：退队（尽力而为，失败也只是等 host 侧租约/重启收尾）。 */
async function cancelQueued(ticket: string): Promise<void> {
  if (ticket === "") return;
  try {
    await client().taskGateRelease(ticket, "cancelled");
  } catch {
    // 退队失败不影响"用户不再等待"这个事实；host 侧队列会在下次 restart/回收时收敛。
  }
}

/**
 * 过闸：能直接进就返回；要排队则轮询到被补位（或用户取消 → 返回 `null`）。
 *
 * @param sessionId - 目标会话全键。
 * @param label - 展示用短标签（一般是提问前几个字）。
 * @param opts - 位次回调 + 取消信号。
 * @returns 放行凭据；`null` = 用户取消排队（调用方**不应**发送，且应把正文还给输入框）。
 */
export async function acquireSlot(
  sessionId: string,
  label?: string,
  opts: AdmissionWaitOptions = {},
): Promise<GateAdmission | null> {
  const c = client();
  const ask = async (): Promise<TaskGateTicket | null> => {
    try {
      return await c.taskGateAcquire({ sessionId, ...(label ? { label } : {}) });
    } catch {
      return null; // 约束 1：闸门不可用 → 放行
    }
  };

  const first = await ask();
  if (first === null) return { ticket: "", granted: true };
  if (first.state === "granted") return { ticket: first.ticket, granted: true };
  if (first.state === "gone") return { ticket: "", granted: true };

  let ticket = first.ticket;
  opts.onPosition?.(first.position ?? 1);

  for (;;) {
    if (opts.signal?.aborted) {
      await cancelQueued(ticket);
      return null;
    }
    await sleep(POLL_MS);
    if (opts.signal?.aborted) {
      await cancelQueued(ticket);
      return null;
    }
    let view: TaskGateTicket;
    try {
      view = await c.taskGateRenew(ticket);
    } catch {
      continue; // 抖动：下一拍再试（排队状态在 host 侧，不会因此丢失）
    }
    if (view.state === "granted") return { ticket, granted: true };
    if (view.state === "gone") {
      // 票被回收（多半是 DSH 重启）：换一张新票继续排（幂等，同会话会复用）。
      const again = await ask();
      if (again === null) return { ticket: "", granted: true };
      if (again.state === "granted") return { ticket: again.ticket, granted: true };
      ticket = again.ticket;
      opts.onPosition?.(again.position ?? 1);
      continue;
    }
    opts.onPosition?.(view.position ?? 1);
  }
}

/** 释放槽位（回合结束 / 发送失败回滚）。尽力而为，绝不抛错影响聊天主链路。 */
export async function releaseSlot(ticket: string, reason: "done" | "cancelled" = "done"): Promise<void> {
  if (ticket === "") return;
  try {
    await client().taskGateRelease(ticket, reason);
  } catch {
    // 释放失败：租约 120s 后自动回收，不阻塞用户。
  }
}

/**
 * 启动租约续期（回合进行中调用），返回停止函数。
 * 回合结束时**必须先 stopLease() 再 release** —— 否则续期会把已释放的票当成在飞重新占位。
 */
export function startLeaseRenewal(ticket: string): () => void {
  if (ticket === "") return () => undefined;
  const c = client();
  const timer = window.setInterval(() => {
    void c.taskGateRenew(ticket).catch(() => undefined);
  }, RENEW_MS);
  return () => window.clearInterval(timer);
}
