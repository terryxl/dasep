/**
 * 审批详情弹层（业务审核单）：点列表里的「审批 / 驳回」都先落到这里。
 *
 * 为什么要有它：列表一行只有「单号 + 改前→改后」的摘要，但裁决是要担责的动作 ——
 * 审批人必须先看到完整单据（目标行、命中规则、来源会话、完整入参摘要、过期时间），
 * 再在**同一个弹层**里给出「通过 / 驳回 + 意见」，而不是在列表上一点就执行。
 *
 * 通过 = **立刻自动执行**（宿主 `approval/ticket-respond` 在改状态后串行调执行器），
 * 所以这里的按钮文案、确认语气、执行结果回显都必须明确，不能让人以为只是"标记一下"。
 */

import { useState } from "react";
import type { ApprovalTask } from "@dasep-ai/common";
import { respondApprovalTicket } from "../../store/taskCenterStore.ts";
import styles from "./approvalCenter.module.scss";

/** 工具名 → 动作词（`…_delete_delete` / `…_update_update` / `…_add_create`）。 */
function verbOf(task: ApprovalTask): string {
    const name = task.toolName ?? "";
    if (name.endsWith("_delete_delete") || name.endsWith(".delete")) return "删除";
    if (name.endsWith("_update_update") || name.endsWith(".update")) return "修改";
    if (name.endsWith("_add_create") || name.endsWith(".create")) return "新建";
    return "业务操作";
}

/** 发起来源：会话 id 的三种约定（mcp = 外部客户端 / page = 全域数映页面按钮 / 其它 = 对话会话）。 */
function sourceOf(task: ApprovalTask): string {
    if (task.sessionId === "mcp") return "MCP 客户端";
    if (task.sessionId === "page") return "全域数映页面";
    return `对话 ${task.sessionId.length > 10 ? `${task.sessionId.slice(0, 8)}…` : task.sessionId}`;
}

function atText(ms: number | undefined): string {
    if (typeof ms !== "number" || !Number.isFinite(ms)) return "—";
    return new Date(ms).toLocaleString("zh-CN", { hour12: false });
}

const STATUS_TEXT: Record<string, string> = {
    pending: "待审批",
    approved: "已通过",
    rejected: "已驳回",
    expired: "已过期",
};

export default function ApprovalDetailModal({
    task,
    onClose,
    onDecided,
}: {
    task: ApprovalTask;
    onClose: () => void;
    /** 裁决完成后回调（父组件据此重拉列表 / 收起选中态）。 */
    onDecided: () => void;
}) {
    const [busy, setBusy] = useState(false);
    const [comment, setComment] = useState("");
    const [error, setError] = useState<string | null>(null);
    /** 自动执行结果（通过时才有）：executed=false 时必须显红，否则审批人会以为改成功了。 */
    const [effect, setEffect] = useState<{ ok: boolean; message: string } | null>(null);
    const [done, setDone] = useState<"approved" | "rejected" | null>(null);

    const pending = task.status === "pending";
    const business = task.business as
        | { type?: string; id?: string; title?: string; systemId?: string; systemName?: string }
        | undefined;

    const decide = async (approve: boolean) => {
        if (busy || !pending) return;
        setBusy(true);
        setError(null);
        const r = await respondApprovalTicket(task.taskId, approve, comment.trim() === "" ? undefined : comment.trim());
        setBusy(false);
        if (!r.ok) {
            setError(r.error ?? "裁决失败");
            return;
        }
        setDone(approve ? "approved" : "rejected");
        if (r.effect !== undefined) {
            setEffect({ ok: r.effect.ok && r.effect.executed, message: r.effect.message });
        }
        // ★ 不在这里关弹层：通过后要让人看清「到底执行成了什么」（`effect.message` 只说了一句话，
        // 执行失败时更是唯一线索）。父组件只负责重拉列表。
        onDecided();
    };

    const open = pending && done === null;

    return (
        <div className={styles.overlay} role="dialog" aria-modal="true" aria-label={`审批 ${task.ticketCode}`}>
            <div className={styles.modal}>
                <div className={styles.modalHead}>
                    <div>
                        <div className={styles.modalTitle}>
                            {verbOf(task)}审批 · <span className={styles.code}>{task.ticketCode}</span>
                        </div>
                        <div className={styles.modalSub}>
                            {STATUS_TEXT[task.status] ?? task.status}
                            · {sourceOf(task)} · 发起于 {atText(task.askedAt)}
                        </div>
                    </div>
                    <button type="button" className={styles.closeBtn} onClick={onClose} aria-label="关闭">
                        ✕
                    </button>
                </div>

                <div className={styles.modalBody}>
                    <section className={styles.modalSection}>
                        <div className={styles.sectionTitle}>审什么</div>
                        <div className={styles.kv}>
                            <span className={styles.k}>业务系统</span>
                            <span className={styles.v}>
                                {business?.systemName ?? business?.systemId ?? "—"}
                            </span>
                        </div>
                        <div className={styles.kv}>
                            <span className={styles.k}>表单</span>
                            <span className={styles.v}>{business?.title ?? business?.type ?? "—"}</span>
                        </div>
                        <div className={styles.kv}>
                            <span className={styles.k}>目标行主键</span>
                            <span className={`${styles.v} ${styles.mono}`}>{business?.id ?? "—"}</span>
                        </div>
                        <div className={styles.kv}>
                            <span className={styles.k}>动作</span>
                            <span className={styles.v}>
                                {verbOf(task)} · {task.subject?.kind === "operation" ? "单条业务操作" : task.subject?.kind ?? "—"}
                            </span>
                        </div>
                        <div className={styles.kv}>
                            <span className={styles.k}>风险等级</span>
                            <span className={styles.v}>{task.risk ?? "—"}</span>
                        </div>
                    </section>

                    {task.diff !== undefined ? (
                        <section className={styles.modalSection}>
                            <div className={styles.sectionTitle}>会改成什么</div>
                            <div className={styles.diffBox}>
                                <div className={styles.diffBefore}>{task.diff.before}</div>
                                <div className={styles.diffArrow}>→</div>
                                <div className={styles.diffAfter}>{task.diff.after}</div>
                            </div>
                        </section>
                    ) : null}

                    <section className={styles.modalSection}>
                        <div className={styles.sectionTitle}>为什么需要审批</div>
                        <div className={styles.rule}>
                            {task.matchedRule?.reason ?? "命中审批策略（高风险写操作）"}
                            {task.matchedRule?.layer !== undefined ? (
                                <span className={styles.ruleTag}>
                                    {task.matchedRule.layer} · {task.matchedRule.ruleId}
                                </span>
                            ) : null}
                        </div>
                    </section>

                    {typeof task.argsSummary === "string" && task.argsSummary !== "" ? (
                        <section className={styles.modalSection}>
                            <div className={styles.sectionTitle}>提交的入参（脱敏）</div>
                            <pre className={styles.args}>{task.argsSummary}</pre>
                        </section>
                    ) : null}

                    <section className={styles.modalSection}>
                        <div className={styles.kv}>
                            <span className={styles.k}>过期时间</span>
                            <span className={styles.v}>{atText(Date.parse(task.expiresAt))}</span>
                        </div>
                    </section>

                    {open ? (
                        <section className={styles.modalSection}>
                            <div className={styles.sectionTitle}>审核意见（可选）</div>
                            <textarea
                                className={styles.comment}
                                rows={2}
                                value={comment}
                                placeholder="例如：这条是测试数据，可以删"
                                onChange={(e) => setComment(e.target.value)}
                            />
                        </section>
                    ) : null}

                    {error !== null ? <div className={styles.error}>{error}</div> : null}
                    {done !== null ? (
                        <div className={done === "approved" ? styles.okNote : styles.warnNote}>
                            {done === "approved" ? "已通过。" : "已驳回。"}
                            {effect !== null ? `自动执行：${effect.message}` : ""}
                        </div>
                    ) : null}
                </div>

                <div className={styles.modalFoot}>
                    <div className={styles.footHint}>
                        {done !== null
                            ? effect !== null
                                ? "结果见上方回显。"
                                : "单据状态已更新。"
                            : open
                                ? "「通过」会立刻向上游执行这次变更；驳回只改单据状态。"
                                : "该单已不在待审状态。"}
                    </div>
                    {open ? (
                        <>
                            <button type="button" className={`${styles.btn} ${styles.no}`} disabled={busy} onClick={() => void decide(false)}>
                                {busy ? "处理中…" : "驳回"}
                            </button>
                            <button type="button" className={`${styles.btn} ${styles.ok}`} disabled={busy} onClick={() => void decide(true)}>
                                {busy ? "处理中…" : "通过并执行"}
                            </button>
                        </>
                    ) : (
                        <button type="button" className={styles.btn} onClick={onClose}>
                            关闭
                        </button>
                    )}
                </div>
            </div>
        </div>
    );
}
