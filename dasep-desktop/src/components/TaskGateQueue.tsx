/**
 * TaskGateQueue —— T5 并发闸门的「排队桶」（任务中心面板里的一节）。
 *
 * ★ 闸门的**开关与上限已挪到「设置 · 通用 · 任务并发阀门」**（`pages/setting/GeneralSettings.tsx`）——
 *   那是**配置**，不该长在任务视图里；这里只保留「排队」这一**运行时状态**
 *   （含 T11 排序 / 取消退队）。本组件不再发起任何配置写入。
 *   ★ 存储口径没变（只是**读**的入口不同）：
 *     **配置**（开关 / 上限）落 `~/.dasep/dasep-desktop/config.yml` 的 `taskGate` 键 —— 设置页
 *     走通用 config 桥读它（`getDesktopConfig`，见 store/gateConfigStore.ts）；本组件的排队桶
 *     走 `dasep-task/gate/status`。两边看到的是同一份（host 按 mtime 热重载 yml）。
 *     **运行时状态**（在飞 / 队列）落 `<dasep home>/dasep-task-gate.json` ——
 *     见 host/task-center/gate.ts 文件头。
 *
 * 语义提醒（写文案时别写反）：
 *  - **超额是排队，不是拒绝** → 队列里的任务会自己跑起来，用户不需要做任何事，
 *    所以排队行**不**给「开始」按钮，只给「取消排队」。
 *  - **排序只改先后，不改公平性**（T11）：↑↓ 只换队列内部位次，提不到"正在跑的会话前面"
 *    （槽位是租约），也不重置 enqueuedAt。排序结果以 host 返回为准，不做乐观排序。
 *  - 闸门是**产品策略**、不是 DSH 内核强制（RPC 层拦不到，见 host/task-center/gate.ts）：
 *    它只约束本客户端；关掉它 = 不再排队，代价是并发不受控。
 */

import { useState } from "react";
import type { TaskGateStatus } from "@dasep-ai/component/src/chat-view/services/types.ts";
import { cancelTaskGateTicket, moveTaskGateTicket } from "../store/taskCenterStore.ts";
import styles from "../styles/taskCenter.module.scss";

export default function TaskGateQueue({
  gate,
  titleOf,
  onOpenChat,
}: {
  gate: TaskGateStatus | null;
  /** owner 会话 id → 显示标题（面板统一从 session meta 构建，这里只消费）。 */
  titleOf: (sessionId: string) => string;
  onOpenChat: (sessionId: string) => void;
}) {
  const [busy, setBusy] = useState(false);

  if (gate === null) return null;

  // 没人排队：闸门开着就整节不渲染；关着才给一行只读提示 —— 否则面板上看不出
  // 「为什么任务不再排队了」，会以为是闸门挂了。
  if (gate.queue.length === 0) {
    return gate.enabled ? null : (
      <div className={styles.section}>
        <div className={styles.gateOffHint}>任务并发阀门已关闭（任务不再排队） · 可在「设置 · 通用」开启</div>
      </div>
    );
  }

  // `limit` 为 null = 闸门关闭（不限制），展示时回落到 host 按 CPU 算的默认值。
  const limit = gate.limit ?? gate.defaultLimit;

  return (
    <div className={styles.section}>
      <div className={styles.sectionTitle}>
        排队中（空出槽位即自动开始）
        {/* 只读上下文：说明"在等什么数量级"；改上限请去设置页。 */}
        <span className={styles.gateHint}>
          {gate.enabled ? ` · 上限 ${limit}` : " · 闸门已关闭"}
        </span>
      </div>
      {gate.queue.map((t) => (
        <div key={t.ticket} className={styles.queueRow}>
          <span className={styles.queuePos}>#{t.position}</span>
          <button
            type="button"
            className={styles.queueTitle}
            onClick={() => onOpenChat(t.sessionId)}
            title={t.label ? `${t.label} · 切换到该会话` : "切换到该会话"}
          >
            {t.label ? `${titleOf(t.sessionId)} · ${t.label}` : titleOf(t.sessionId)}
          </button>
          {/* T11 排序：只在队列内部换位（-1 = 前移）。到边界的按钮直接禁用，
              比点了没反应更诚实；真实顺序以 host 返回的状态为准。 */}
          <button
            type="button"
            className={styles.moveBtn}
            disabled={busy || t.position === undefined || t.position <= 1}
            title="往前挪一位（更早拿到槽位）"
            onClick={() => {
              setBusy(true);
              void moveTaskGateTicket(t.ticket, -1).finally(() => setBusy(false));
            }}
          >
            ↑
          </button>
          <button
            type="button"
            className={styles.moveBtn}
            disabled={busy || t.position === undefined || t.position >= gate.queue.length}
            title="往后挪一位"
            onClick={() => {
              setBusy(true);
              void moveTaskGateTicket(t.ticket, 1).finally(() => setBusy(false));
            }}
          >
            ↓
          </button>
          <button
            type="button"
            className={styles.stopBtn}
            disabled={busy}
            title="取消排队（不改动该会话已提交的内容）"
            onClick={() => {
              setBusy(true);
              void cancelTaskGateTicket(t.ticket).finally(() => setBusy(false));
            }}
          >
            取消
          </button>
        </div>
      ))}
    </div>
  );
}
