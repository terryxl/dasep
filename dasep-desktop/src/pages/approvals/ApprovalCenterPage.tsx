/**
 * 审批中心 —— **独立页面**（2026-11-20，顶栏图标点击进入；悬停仍旧出速览弹层）。
 *
 * 视觉与信息结构对齐首页那张被注释掉的「审批中心」桌面块
 * （`dasep-business/frontend/blocks/approval-center/approval-center.tsx` + 同目录 scss）：
 * 段落标题 + 分段胶囊页签 + 圆角待办行（左图标 / 中标题副标题 / 右侧状态胶囊或悬停操作）。
 * 差别只在：本页是**真实单据**，且行内动作先弹详情再裁决（首页那块是本地演示交互）。
 *
 * 三个页签（用户 2026-11-20 指定）：
 * - **待我审批**：`approval/ticket-list` 的 pending（需要我动作的单据）；
 * - **我发起的**：`approval/ticket-recent` 里**仍待审**的单据（我提交、还没人裁决的）；
 * - **审批历史**：同一份最近单据里**已裁决/已转交/已过期**的部分（审计视角，只读）。
 *
 * 为什么「我发起的」要用 `ticket-recent`：`ticket-list` 不传 sessionId 只返回 pending，
 * 一旦裁决，单据就从待审列表消失，会让人以为"批完就没记录"。
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { ConfirmDialog, ICONS } from "@dasep-ai/component";
import type { ApprovalTask } from "@dasep-ai/common";
import {
  deleteApprovalTicket,
  fetchApprovalRecent,
  refreshTaskCenter,
  respondApprovalTicket,
  setTaskCenterPanelOpen,
  useTaskCenter,
} from "../../store/taskCenterStore.ts";
import ApprovalDetailModal from "./ApprovalDetailModal.tsx";
import styles from "./approvalCenter.module.scss";

type Tab = "in" | "out" | "history";

/** 工具名 → 动作词（与详情弹层同一口径）。 */
function verbOf(task: ApprovalTask): string {
  const name = task.toolName ?? "";
  if (name.endsWith("_delete_delete") || name.endsWith(".delete")) return "删除";
  if (name.endsWith("_update_update") || name.endsWith(".update")) return "修改";
  if (name.endsWith("_add_create") || name.endsWith(".create")) return "新建";
  return "操作";
}

/** 动作词 → 行首图标（与首页块同一套 ICONS 键）。 */
function iconOf(task: ApprovalTask): React.ReactNode {
  const verb = verbOf(task);
  if (verb === "删除") return ICONS["trash"];
  if (verb === "修改") return ICONS["squarepen"];
  if (verb === "新建") return ICONS["plus"];
  return ICONS["filecheck"];
}

function sourceOf(task: ApprovalTask): string {
  if (task.sessionId === "mcp") return "MCP 客户端";
  if (task.sessionId === "page") return "业务系统页面";
  return "对话";
}

function atText(ms: number | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "—";
  return new Date(ms).toLocaleString("zh-CN", { hour12: false });
}

/** 状态 → 胶囊文案 + 样式键（覆盖 `ApprovalTaskStatus` 全量，含 transferred）。 */
const STATUS_LABEL: Record<string, { text: string; cls: "stWait" | "stDoing" | "stOk" | "stNo" | "stDim" }> = {
  pending: { text: "待审批", cls: "stWait" },
  approved: { text: "已通过", cls: "stOk" },
  rejected: { text: "已驳回", cls: "stNo" },
  expired: { text: "已过期", cls: "stDim" },
  transferred: { text: "已转交", cls: "stDoing" },
};

export default function ApprovalCenterPage() {
  const snap = useTaskCenter();
  const [tab, setTab] = useState<Tab>("in");
  /** 最近单据（含终态）—— `approval/ticket-recent` 的一次性结果，不进常驻轮询。 */
  const [recent, setRecent] = useState<readonly ApprovalTask[]>([]);
  const [recentLoading, setRecentLoading] = useState(false);
  /** 正在详情弹层里看的单（null = 未打开）。 */
  const [selected, setSelected] = useState<ApprovalTask | null>(null);
  /** 行尾删除 / 驳回的二次确认目标（用共享 ConfirmDialog，不用 window.confirm —— Tauri 壳里不弹）。 */
  const [deleteTarget, setDeleteTarget] = useState<ApprovalTask | null>(null);
  const [rejectTarget, setRejectTarget] = useState<ApprovalTask | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** 按业务系统过滤（'' = 全部）：只影响列表展示，不影响取数。 */
  const [sysFilter, setSysFilter] = useState("");

  /** 待审单：来自 store 的 3s 一拍（只需 pending，够快）。 */
  const pending = useMemo(
    () => [...snap.approvalTickets].sort((a, b) => b.askedAt - a.askedAt),
    [snap.approvalTickets],
  );

  /** 拉最近单据（含终态）。失败只提示，不覆盖上一次结果。 */
  const loadRecent = useCallback(async () => {
    setRecentLoading(true);
    try {
      const tickets = await fetchApprovalRecent(100);
      setRecent([...tickets].sort((a, b) => b.askedAt - a.askedAt));
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      // 「未知方法」= DSH 进程还是旧版本（`approval/ticket-recent` 是 2026-11-20 新加的通道）。
      // 直白提示「重启服务」，而不是把一条 RPC 内部错误原样糊在用户脸上。
      setError(
        msg.includes("未知方法") || msg.includes("unknown")
          ? "「我发起的 / 审批历史」需要重启 DSH 服务后可用（本次新增的 approval/ticket-recent 尚未被当前进程加载）。待审列表不受影响。"
          : `最近单据拉取失败：${msg}`,
      );
    } finally {
      setRecentLoading(false);
    }
  }, []);

  // 页面挂载 = 处于展开态：启动综合轮询；卸载即关闭（顶栏入口常驻不触发轮询）。
  useEffect(() => {
    setTaskCenterPanelOpen(true);
    return () => setTaskCenterPanelOpen(false);
  }, []);

  // 页面挂载：拉一拍待审（不等 3s）+ 拉最近单据。
  useEffect(() => {
    void refreshTaskCenter();
    void loadRecent();
  }, [loadRecent]);

  /** 最近单据（recent 未就绪时先用待审顶上），按状态分流到两个页签。 */
  const all = useMemo(
    () => (recent.length > 0 ? recent : pending),
    [recent, pending],
  );
  /** 我发起的：只留未审核（pending）—— 已决单一律进「审批历史」。 */
  const mine = useMemo(() => all.filter((t) => t.status === "pending"), [all]);
  /** 审批历史：所有非 pending（已通过/已驳回/已过期/已转交）。 */
  const history = useMemo(() => all.filter((t) => t.status !== "pending"), [all]);

  const rows = tab === "in" ? pending : tab === "out" ? mine : history;

  /** 过滤下拉的候选：当前三个页签的全集里出现过的系统（同 id 去重，取到名字优先）。 */
  const systemOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const t of all) {
      const business = t.business as { systemId?: string; systemName?: string } | undefined;
      const id = typeof business?.systemId === "string" ? business.systemId : "";
      if (id === "" || seen.has(id)) continue;
      seen.set(id, typeof business?.systemName === "string" && business.systemName !== "" ? business.systemName : id);
    }
    return [...seen.entries()].map(([id, name]) => ({ id, name }));
  }, [all]);

  /** 过滤后的行（`rows` 之外再按系统收窄；系统已不在候选里时视为"全部"）。 */
  const shownRows = useMemo(() => {
    if (sysFilter === "") return rows;
    return rows.filter((t) => {
      const business = t.business as { systemId?: string } | undefined;
      return typeof business?.systemId === "string" && business.systemId === sysFilter;
    });
  }, [rows, sysFilter]);

  /** 从列表直接驳回：只打开共享确认弹层，真正执行在 confirmReject。 */
  const quickReject = useCallback((task: ApprovalTask) => {
    if (busy !== null) return;
    setError(null);
    setRejectTarget(task);
  }, [busy]);

  const confirmReject = useCallback(async () => {
    const task = rejectTarget;
    if (task === null || busy !== null) return;
    setRejectTarget(null);
    setBusy(task.taskId);
    const r = await respondApprovalTicket(task.taskId, false);
    setBusy(null);
    if (!r.ok) setError(r.error ?? "驳回失败");
    else void loadRecent();
  }, [rejectTarget, busy, loadRecent]);

  /** 统一刷新：待审 + 最近单据一起拉（顶栏「刷新」与裁决后都用它）。 */
  const refreshAll = useCallback(() => {
    void refreshTaskCenter();
    void loadRecent();
  }, [loadRecent]);

  /** 行尾红色「删除」：只打开共享确认弹层，真正执行在 confirmDelete。 */
  const quickDelete = useCallback((task: ApprovalTask) => {
    if (busy !== null) return;
    setError(null);
    setDeleteTarget(task);
  }, [busy]);

  const confirmDelete = useCallback(async () => {
    const task = deleteTarget;
    if (task === null || busy !== null) return;
    setDeleteTarget(null);
    setBusy(task.taskId);
    const r = await deleteApprovalTicket(task.taskId);
    setBusy(null);
    if (!r.ok) setError(r.error ?? "删除失败");
    else refreshAll();
  }, [deleteTarget, busy, refreshAll]);

  const renderRow = (t: ApprovalTask) => {
    const business = t.business as
      | { title?: string; id?: string; systemName?: string; systemId?: string }
      | undefined;
    const status = STATUS_LABEL[t.status] ?? { text: t.status, cls: "stDim" as const };
    const isPending = t.status === "pending";
    return (
      <article
        key={t.taskId}
        className={`${styles.todo} ${isPending ? styles.pending : styles.settled}`}
      >
        <button
          type="button"
          className={styles.todoMain}
          onClick={() => {
            setError(null);
            setSelected(t);
          }}
          title="点击查看单据详情"
        >
          <span className={styles.tIc}>{iconOf(t)}</span>
          <span className={styles.tBody}>
            <span className={styles.tTitle}>
              <span className={styles.target}>
                {business?.systemName ?? business?.systemId ?? ""}
                {business?.title !== undefined ? ` · ${business.title}` : ""}
              </span>
              <span className={styles.verb}>{verbOf(t)}</span>
              <span className={styles.code}>{t.ticketCode}</span>
            </span>
            <span className={styles.tSub}>
              {typeof business?.id === "string" ? (
                <span className={styles.mono}>id={business.id}</span>
              ) : null}
              {t.diff !== undefined ? (
                <span className={styles.diffInline}>
                  <span className={styles.before}>{t.diff.before}</span>
                  <span className={styles.arrow}>→</span>
                  <span className={styles.after}>{t.diff.after}</span>
                </span>
              ) : (
                <span>{t.matchedRule?.reason ?? "命中审批策略"}</span>
              )}
              <span className={styles.who}>
                {sourceOf(t)} · {atText(t.askedAt)}
              </span>
            </span>
          </span>
          {!isPending ? (
            <span className={`${styles.tStatus} ${styles[status.cls]}`}>{status.text}</span>
          ) : null}
        </button>
        <div className={styles.tOps}>
          {isPending ? (
            <>
              <button
                type="button"
                className={`${styles.btn} ${styles.primary}`}
                onClick={() => {
                  setError(null);
                  setSelected(t);
                }}
              >
                审批
              </button>
              <button
                type="button"
                className={`${styles.btn} ${styles.ghost}`}
                disabled={busy !== null}
                onClick={() => quickReject(t)}
              >
                {busy === t.taskId ? "驳回中…" : "驳回"}
              </button>
            </>
          ) : null}
          <button
            type="button"
            className={`${styles.btn} ${styles.del}`}
            disabled={busy !== null}
            aria-label={`删除 ${t.ticketCode}`}
            title="删除这条审批单记录（不可恢复，且不回退已执行的业务操作）"
            onClick={() => quickDelete(t)}
          >
            {busy === t.taskId ? "删除中…" : "删除"}
          </button>
        </div>
      </article>
    );
  };

  return (
    <div className={styles.page}>
      <div className={styles.section}>
        <div className={styles.pageHead}>
          <div className={styles.headMain}>
            <span className={styles.pageIcon}>{ICONS["bell"]}</span>
            <div className={styles.headText}>
              <h1 className={styles.pageTitle}>审批中心</h1>
              <p className={styles.pageDesc}>处理需要你裁决的业务写操作，并跟踪已提交单据的状态。</p>
            </div>
          </div>
          <button
            type="button"
            className={`${styles.btn} ${styles.refreshBtn}`}
            onClick={refreshAll}
            disabled={recentLoading}
          >
            <span className={styles.btnIcon}>{ICONS["refresh"]}</span>
            {recentLoading ? "刷新中…" : "刷新"}
          </button>
        </div>

        <div className={styles.tabsBar}>
          <div className={styles.apvTabs} role="group" aria-label="审批列表范围">
            <button
              type="button"
              className={tab === "in" ? `${styles.atTab} ${styles.on}` : styles.atTab}
              aria-pressed={tab === "in"}
              onClick={() => setTab("in")}
            >
              待我审批
              <span className={`${styles.cnt}${pending.length > 0 ? "" : ` ${styles.zero}`}`}>{pending.length}</span>
            </button>
            <button
              type="button"
              className={tab === "out" ? `${styles.atTab} ${styles.on}` : styles.atTab}
              aria-pressed={tab === "out"}
              onClick={() => setTab("out")}
            >
              我发起的
              <span className={`${styles.cnt} ${styles.cyan}`}>{mine.length}</span>
            </button>
            <button
              type="button"
              className={tab === "history" ? `${styles.atTab} ${styles.on}` : styles.atTab}
              aria-pressed={tab === "history"}
              onClick={() => setTab("history")}
            >
              审批历史
              <span className={`${styles.cnt} ${styles.dimCnt}`}>{history.length}</span>
            </button>
          </div>
        </div>

        {snap.lastError !== null && snap.lastError !== "" ? (
          <div className={styles.error} role="alert">
            <span className={styles.errorIcon}>{ICONS["alert"]}</span>
            <span>审批服务异常：{snap.lastError}</span>
          </div>
        ) : null}
        {error !== null ? (
          <div className={styles.error} role="alert">
            <span className={styles.errorIcon}>{ICONS["alert"]}</span>
            <span>{error}</span>
          </div>
        ) : null}

        <div className={styles.listMeta}>
          <span>
            {tab === "in" ? "待你处理" : tab === "out" ? "我提交且仍待审的单据" : "已裁决与已过期"} · 共 {shownRows.length} 条
            {sysFilter !== "" && shownRows.length !== rows.length ? `（已筛，全量 ${rows.length} 条）` : ""}
          </span>
          <div className={styles.metaRight}>
            {systemOptions.length > 1 ? (
              <select
                className={styles.sysSelect}
                value={sysFilter}
                onChange={(e) => setSysFilter(e.target.value)}
                aria-label="按业务系统过滤"
                title="按业务系统过滤（只影响本页展示）"
              >
                <option value="">全部系统</option>
                {systemOptions.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            ) : null}
            <span>按发起时间倒序</span>
          </div>
        </div>

        {shownRows.length === 0 ? (
          <div className={styles.empty}>
            <span className={styles.emptyIcon}>{ICONS["filecheck"]}</span>
            <div className={styles.emptyTitle}>
              {sysFilter !== "" && rows.length > 0
                ? "该系统当前没有单据"
                : tab === "in"
                  ? "没有待审的业务单据"
                  : tab === "out"
                    ? "没有仍待审的发起单据"
                    : "还没有已裁决的记录"}
            </div>
            <div className={styles.emptyHint}>
              在对话里说「删除这一条」、或在业务系统表单页点「删除 / 保存」后，单据会出现在这里；
              点行可看完整单据，再在详情里「通过并执行」或「驳回」。
            </div>
          </div>
        ) : (
          <div className={styles.todoList}>{shownRows.map(renderRow)}</div>
        )}
      </div>

      {selected !== null ? (
        <ApprovalDetailModal
          task={selected}
          onClose={() => setSelected(null)}
          onDecided={() => {
            // ★ 只重拉数据，不关弹层：弹层里要回显自动执行结果（executed/message），
            // 关掉就看不到了。关闭由弹层自己的「关闭」按钮/✕ 触发。
            refreshAll();
          }}
        />
      ) : null}

      {rejectTarget !== null ? (
        <ConfirmDialog
          title="驳回审批单"
          description={
            <>
              驳回 <strong>{rejectTarget.ticketCode}</strong>？驳回后不可撤销，需要重新提交才会再建单。
            </>
          }
          confirmText="驳回"
          danger
          confirmDisabled={busy !== null}
          onConfirm={() => void confirmReject()}
          onCancel={() => setRejectTarget(null)}
        />
      ) : null}

      {deleteTarget !== null ? (
        <ConfirmDialog
          title="删除审批单"
          description={
            deleteTarget.status === "pending" ? (
              <>
                确认删除 <strong>{deleteTarget.ticketCode}</strong>？此单还在待审，删除后对应操作不会再执行。
                只删除这条审批记录，不改业务数据，且不可恢复。
              </>
            ) : (
              <>
                确认删除 <strong>{deleteTarget.ticketCode}</strong>？只删除这条审批记录，
                不会撤销已经执行的业务操作，且不可恢复。
              </>
            )
          }
          confirmText="删除"
          danger
          confirmDisabled={busy !== null}
          onConfirm={() => void confirmDelete()}
          onCancel={() => setDeleteTarget(null)}
        />
      ) : null}
    </div>
  );
}
