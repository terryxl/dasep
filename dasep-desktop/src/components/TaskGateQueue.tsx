/**
 * TaskGateQueue —— T5 并发闸门的 UI（任务中心面板里的「闸门控制行 + 排队桶」）。
 *
 * 与 TaskCenterPanel 拆开：面板只管「运行中 / 等待中 / 孤儿」三桶的陈列，闸门的
 * 开关 / 上限 / 退队交互集中在这里（数据同源 —— 都来自 taskCenterStore 的同一份快照，
 * 不额外轮询）。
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
import type { TaskGateStatus } from "../services/types.ts";
import {
  cancelTaskGateTicket,
  moveTaskGateTicket,
  setTaskGateConfig,
} from "../store/taskCenterStore.ts";
import styles from "../styles/taskCenter.module.scss";

/** 并发上限的可调范围（与 host 端 GATE_LIMIT_MIN/MAX 对齐）。 */
const LIMIT_MIN = 1;
const LIMIT_MAX = 32;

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

  // `limit` 为 null = 闸门关闭（不限制），此时按钮上回落到按 CPU 算的默认值展示。
  const limit = gate.limit ?? gate.defaultLimit;
  const apply = (input: Parameters<typeof setTaskGateConfig>[0]): void => {
    if (busy) return;
    setBusy(true);
    void setTaskGateConfig(input).finally(() => setBusy(false));
  };

  return (
    <>
      <div className={styles.section}>
        <div className={styles.gateRow}>
          <span className={styles.gateLabel}>并发闸门</span>
          <button
            type="button"
            className={`${styles.gateToggle} ${gate.enabled ? "" : styles.gateToggleOff}`}
            disabled={busy}
            title={gate.enabled ? "关闭后不再排队（并发不受控，可能拖垮机器）" : "开启后超额任务排队等槽位"}
            onClick={() => apply({ enabled: !gate.enabled })}
          >
            {gate.enabled ? `已开启 ${gate.active.length}/${limit}` : "已关闭"}
          </button>
          {gate.enabled ? (
            <>
              <button
                type="button"
                className={styles.gateBtn}
                disabled={busy || limit <= LIMIT_MIN}
                title="减少同时运行的会话数"
                onClick={() => apply({ limit: Math.max(LIMIT_MIN, limit - 1) })}
              >
                −
              </button>
              <button
                type="button"
                className={styles.gateBtn}
                disabled={busy || limit >= LIMIT_MAX}
                title="增加同时运行的会话数（越多越吃配额）"
                onClick={() => apply({ limit: Math.min(LIMIT_MAX, limit + 1) })}
              >
                ＋
              </button>
              {gate.auto ? (
                <span className={styles.gateHint}>按 CPU 自动（{gate.cpuCount} 核）</span>
              ) : (
                <button
                  type="button"
                  className={styles.gateBtn}
                  disabled={busy}
                  title="恢复默认：按 CPU 核数 × 1.5 自动定上限"
                  onClick={() => apply({ limit: null })}
                >
                  恢复自动
                </button>
              )}
            </>
          ) : null}
        </div>
      </div>

      {gate.queue.length > 0 ? (
        <div className={styles.section}>
          <div className={styles.sectionTitle}>排队中（空出槽位即自动开始）</div>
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
      ) : null}
    </>
  );
}
