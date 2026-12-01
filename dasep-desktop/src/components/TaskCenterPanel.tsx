/**
 * TaskCenterPanel —— 任务中心面板（T3，只读投影 + 停止/展开输出两个动作）。
 *
 * 挂载点：**只此一个** —— 顶栏「任务中心」按钮的弹层（`components/TaskCenterPopover.tsx`），
 * 由后者 **懒加载** 本组件（`lazy(() => import("./TaskCenterPanel.tsx"))`），
 * 任务中心代码不进首屏 bundle。
 * ★ 2026-10-15：原侧栏折叠卡片（`AiSidebarTasks.tsx`）已删除 —— 入口统一到顶栏按钮，
 *   那一份只是折叠壳（面板/store 都不依赖它）。
 *
 * 设计要点（concurrency-and-tasks.zh.md §4.6）：
 *  - **三桶并列**：运行中（job 按会话分组，无主 job 归「系统任务」；带 T6 卡住段位）/ 等待中
 *    （全局挂起审批，点会话名直接跳过去处理）/ 排队（T5 闸门，见 TaskGateQueue）。孤儿单独一节。
 *  - **投影，不是新状态机**：真源始终是 ctx.jobs + Session；停止后**不乐观更新**，
 *    等下一拍轮询的终态帧自动收敛。
 *  - **job 展开**：接 taskFollow 非消耗式流（绝对偏移自续读）；`lossy` 帧显示
 *    「部分输出已丢弃」。展开才拉输出（每秒一拍），收起即停。
 *  - 点「等待中」行 = requestFocusTool(callId) 先登记一次性焦点 + onOpenChat(sessionId)
 *    切过去；目标会话里对应 ToolCard 自动滚动进视口并高亮（T13 / business-approval.zh.md §4.6）。
 *    运行中 / 排队行仅切会话（onOpenChat）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ApprovalAskView, ApprovalTask } from "@dasep-ai/common";
import { sessionDisplayTitle } from "@dasep-ai/component/src/chat-view/store/sessionTitle.ts";
import {
  useSessionList,
  createRpcClient,
  buildRerunText,
  requestRerun,
  type RerunSource,
} from "@dasep-ai/component";
import type { TaskFollowValue, TaskJobView } from "@dasep-ai/component/src/chat-view/services/types.ts";
import {
  refreshTaskCenter,
  requestTaskKill,
  respondApprovalTicket,
  setTaskCenterPanelOpen,
  useTaskCenter,
} from "../store/taskCenterStore.ts";
import { requestFocusTool } from "@dasep-ai/component/src/chat-view/store/toolFocusStore.ts";
import TaskGateQueue from "./TaskGateQueue.tsx";
import styles from "../styles/taskCenter.module.scss";

/** 会话行条目（运行中桶的分组行）。 */
interface SessionGroup {
  ownerId: string | null;
  title: string;
  jobs: readonly TaskJobView[];
}

const TERMINAL_LABEL: Record<TaskJobView["status"], string> = {
  running: "运行中",
  stopping: "停止中",
  completed: "已完成",
  killed: "已停止",
  failed: "已失败",
};

function elapsed(startedAt: number, endedAt?: number): string {
  const ms = Math.max(0, (endedAt ?? Date.now()) - startedAt);
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  if (h > 0) return `${h}:${String(m % 60).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
  return `${m}:${String(s % 60).padStart(2, "0")}`;
}

/**
 * token 数的显示 —— **全应用统一以 k 为单位**（与员工模块任务审计页同一口径）。
 *
 * 面板在窄侧栏里，塞六位数会把头部挤爆；< 10k 给两位小数、≥ 10k 给一位，
 * 百万级也照样折成 k（1234.6k），不再出现 M。
 */
function compactTokens(n: number): string {
  const k = n / 1000;
  return `${k < 10 ? k.toFixed(2) : k.toFixed(1)}k`;
}

/**
 * T10「重跑」按钮（**两步确认**）。
 *
 * ⚠️ 它**不是**"重新执行那个 job"：`JobView` 不带原始调用参数（只有 label），host 侧无从
 * 按原样重放；且绕过工具链直接重起会**绕开权限门**（sandbox_permissions / 只读档硬拦）。
 * 所以行为是「切到该会话 + 把重跑请求**填进输入框**」，**不自动发送** —— 理由见
 * store/taskRerun.ts 文件头（T7 的幂等键在工具层，job 层拿不到，无从判断副作用）。
 *
 * 两步的原因：重跑真实消耗 token 且可能重复副作用，一次误点不该直接产生后果。
 * 确认态 4s 后自动撤销（避免"点了一次没反应、过一会儿手一抖又点一下"）。
 */
function RerunButton({
  src,
  ownerId,
  onOpenChat,
}: {
  src: RerunSource;
  /** owner 会话全键；无主 job（系统任务）没有可交接的会话 → 不显示按钮。 */
  ownerId: string | undefined;
  onOpenChat: (sessionId: string) => void;
}) {
  const [phase, setPhase] = useState<"idle" | "confirm" | "done">("idle");

  useEffect(() => {
    if (phase === "idle") return;
    const timer = window.setTimeout(() => setPhase("idle"), phase === "confirm" ? 4000 : 2500);
    return () => window.clearTimeout(timer);
  }, [phase]);

  // 无主任务：没有会话可交接 —— 宁可不给按钮，也不给一个必然失败的按钮。
  if (ownerId === undefined) return null;

  const label = phase === "confirm" ? "确认重跑？" : phase === "done" ? "已填入输入框" : "重跑";

  return (
    <button
      type="button"
      className={`${styles.rerunBtn} ${phase === "confirm" ? styles.rerunConfirm : ""}`}
      title={
        phase === "confirm"
          ? "再点一次：切到该会话，把重跑请求填入输入框（不自动发送）"
          : "把重跑请求填入该会话的输入框（不自动发送；会消耗 token，重跑前请确认不会重复副作用）"
      }
      onClick={() => {
        if (phase === "confirm") {
          requestRerun(ownerId, buildRerunText(src));
          onOpenChat(ownerId);
          setPhase("done");
          return;
        }
        if (phase === "idle") setPhase("confirm");
      }}
    >
      {label}
    </button>
  );
}

/** 单个 job 行（含展开输出流 / 停止 / T6 卡住段位 / T10 失败重跑）。 */
function JobRow({
  job,
  canStop,
  onOpenChat,
}: {
  job: TaskJobView;
  canStop: boolean;
  onOpenChat: (sessionId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [killing, setKilling] = useState(false);
  const terminal = job.status === "completed" || job.status === "killed" || job.status === "failed";
  // T6：看门狗段位（② stale 黄 / ③ overdue 红）。⚠️ `overdue` 只是**建议** ——
  // 看门狗从不自动杀，红点也不改按钮语义（仍是用户点才停）。
  const watch = terminal ? undefined : job.watch;
  const alarmed = watch !== undefined && watch.level !== "ok";
  const dotClass = alarmed ? watch.level : job.status;

  return (
    <div className={styles.jobRow}>
      <div className={styles.jobLine}>
        <span className={`${styles.dot} ${styles[dotClass]}`} aria-hidden />
        <button
          type="button"
          className={styles.jobLabel}
          onClick={() => setExpanded((v) => !v)}
          title={job.label}
        >
          {job.label}
        </button>
        {job.progress ? <span className={styles.progress}>{job.progress}</span> : null}
        {alarmed ? (
          <span
            className={`${styles.badge} ${styles[watch.level]}`}
            title={`${watch.reason}（阈值：产出 ${Math.round(watch.outputStallMs / 60000)} 分钟 / 进展 ${Math.round(
              watch.progressStallMs / 60000,
            )} 分钟${watch.declared ? "，来自任务声明" : ""}）`}
          >
            {watch.level === "overdue" ? "疑似卡死" : "可能卡住"}
          </span>
        ) : null}
        <span className={styles.elapsed}>{elapsed(job.startedAt, job.finishedAt)}</span>
        {terminal ? <span className={`${styles.badge} ${styles[job.status]}`}>{TERMINAL_LABEL[job.status]}</span> : null}
        {/* T10：只对「失败」给重跑 —— `killed` 是用户主动停的，不主动提议（避免打扰）；
            `completed` 无需重跑；孤儿由下面单独一节给（它们根本没有 job 行）。 */}
        {job.status === "failed" ? (
          <RerunButton
            src={{
              kind: job.kind,
              label: job.label,
              status: job.status,
              ...(job.detail !== undefined ? { detail: job.detail } : {}),
            }}
            ownerId={job.ownerId}
            onOpenChat={onOpenChat}
          />
        ) : null}
        {!terminal && canStop ? (
          <button
            type="button"
            className={styles.stopBtn}
            disabled={killing}
            title={watch?.suggestKill ? "已超出预期时长，建议停止" : "停止该任务"}
            onClick={() => {
              setKilling(true);
              void requestTaskKill(job.id).finally(() => setKilling(false));
            }}
          >
            {killing ? "停止中…" : watch?.suggestKill ? "建议停止" : "停止"}
          </button>
        ) : null}
      </div>
      {expanded ? <JobOutput jobId={job.id} settled={terminal} /> : null}
    </div>
  );
}

/** job 输出流（展开时每秒自续读一拍；`lossy` 帧提示「部分输出已丢弃」）。 */
function JobOutput({ jobId, settled }: { jobId: string; settled: boolean }) {
  const [text, setText] = useState("");
  const [lossy, setLossy] = useState(false);
  const [gone, setGone] = useState(false);
  const cursorRef = useRef(0);
  const boxRef = useRef<HTMLPreElement | null>(null);

  useEffect(() => {
    let alive = true;
    cursorRef.current = 0;
    const rpc = createRpcClient();
    const tick = async (): Promise<void> => {
      try {
        const v: TaskFollowValue = await rpc.taskFollow(jobId, cursorRef.current);
        if (!alive) return;
        if (v.gone) {
          setGone(true);
          return;
        }
        cursorRef.current = v.next;
        if (v.lossy) setLossy(true);
        if (v.chunks.length > 0) {
          setText((prev) => {
            const joined = prev + v.chunks.map((c) => c.text).join("");
            // 只留尾部 8KB，防止长任务把面板撑爆（完整输出归 spill 文件管）。
            return joined.length > 8192 ? joined.slice(-8192) : joined;
          });
        }
        if (v.settled && v.chunks.length === 0) return; // 终态且无新字节：停拍。
      } catch {
        // 输出通道瞬断：下一拍再试。
      }
    };
    void tick();
    const timer = settled ? null : window.setInterval(() => void tick(), 1000);
    return () => {
      alive = false;
      if (timer !== null) clearInterval(timer);
    };
  }, [jobId, settled]);

  useEffect(() => {
    // 新字节到达时贴底（用户没往上翻才贴；简单起见始终贴底，8KB 上限保证开销可控）。
    const box = boxRef.current;
    if (box) box.scrollTop = box.scrollHeight;
  }, [text]);

  if (gone) return <div className={styles.outputBox + " " + styles.outputGone}>任务已消失（可能因进程重启）</div>;
  return (
    <pre ref={boxRef} className={styles.outputBox}>
      {lossy ? <div className={styles.outputLossy}>⚠ 部分输出已丢弃（保留窗口之外）</div> : null}
      {text || "（暂无输出）"}
    </pre>
  );
}

export default function TaskCenterPanel({
  onOpenChat,
}: {
  /** 点击会话名跳到该会话（任务中心不外跳，直接切会话）。 */
  onOpenChat: (sessionId: string) => void;
}) {
  const snap = useTaskCenter();
  const { metaRows } = useSessionList();

  // 面板挂载 = 处于展开态：启动 3s 综合轮询；卸载即关闭（顶栏入口常驻但不触发轮询）。
  useEffect(() => {
    setTaskCenterPanelOpen(true);
    return () => setTaskCenterPanelOpen(false);
  }, []);

  /**
   * 正在裁决的审核单 id（按钮禁用 + 文案切换）。
   * 单张单的裁决是「读 revision → 更新状态」，成功即重拉一拍；不乐观改列表。
   */
  const [ticketBusy, setTicketBusy] = useState<string | null>(null);
  const [ticketError, setTicketError] = useState<string | null>(null);
  /** 最近一次「通过」的自动执行结果（改成了什么 / 为什么没执行）。 */
  const [ticketEffect, setTicketEffect] = useState<{ ok: boolean; message: string } | null>(null);
  const decideTicket = useCallback(async (taskId: string, approve: boolean) => {
    if (ticketBusy !== null) return;
    setTicketBusy(taskId);
    setTicketError(null);
    setTicketEffect(null);
    const r = await respondApprovalTicket(taskId, approve);
    setTicketBusy(null);
    if (!r.ok) {
      setTicketError(r.error ?? "裁决失败");
      return;
    }
    // ★ 通过 = 已经自动执行完了（不用回会话重发）。结果必须显示：
    //   executed=false（旧单缺入参 / 执行失败）时审批人更要看到，否则会以为已经改过了。
    if (r.effect !== undefined) {
      setTicketEffect({ ok: r.effect.ok && r.effect.executed, message: r.effect.message });
    }
  }, [ticketBusy]);

  // owner 会话标题：meta 的 user_title → 占位名（会话 <id 前8位>）。
  const titleByOwner = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of metaRows) {
      if (m.user_title) map.set(m.session_id, m.user_title);
    }
    return map;
  }, [metaRows]);

  const groups = useMemo<SessionGroup[]>(() => {
    const byOwner = new Map<string, TaskJobView[]>();
    const unowned: TaskJobView[] = [];
    for (const j of snap.jobs) {
      if (j.ownerId === undefined) {
        unowned.push(j);
      } else {
        const bucket = byOwner.get(j.ownerId);
        if (bucket) bucket.push(j);
        else byOwner.set(j.ownerId, [j]);
      }
    }
    const out: SessionGroup[] = [];
    for (const [ownerId, list] of byOwner) {
      out.push({
        ownerId,
        title: titleByOwner.get(ownerId) ?? sessionDisplayTitle(ownerId),
        jobs: list,
      });
    }
    if (unowned.length > 0) out.push({ ownerId: null, title: "系统任务", jobs: unowned });
    return out;
  }, [snap.jobs, titleByOwner]);

  const refresh = useCallback(() => refreshTaskCenter(), []);

  const runningCount = snap.jobs.filter((j) => j.status === "running" || j.status === "stopping").length;
  /** T6：卡住的 job 数（②黄 + ③红合并；具体段位在行内徽标上）。 */
  const stalledCount = snap.jobs.filter((j) => j.watch !== undefined && j.watch.level !== "ok").length;
  /** 排队里的会话通常**没有** job（还没开始跑），所以标题只能查会话 meta。 */
  const titleOf = useCallback(
    (sid: string) => titleByOwner.get(sid) ?? sessionDisplayTitle(sid),
    [titleByOwner],
  );
  const queuedCount = snap.gate?.queue.length ?? 0;
  // T9-lite：今日 token 用量（**可见指标**，不是闸门 —— 超阈值只着色，不拦任何任务）。
  // 数据来自 host 桥（收全部会话，含没打开过的后台会话），见 host/task-center/usage.ts。
  const usage = snap.usage;
  const usagePct =
    usage !== null && usage.threshold > 0
      ? Math.min(100, Math.round((usage.total / usage.threshold) * 100))
      : 0;

  return (
    <div className={styles.root}>
      <div className={styles.header}>
        <span className={styles.title}>任务中心</span>
        <span className={styles.counts}>
          运行中 {runningCount}
          {stalledCount > 0 ? ` · 卡住 ${stalledCount}` : ""}
          {snap.pendingApprovals.length > 0 ? ` · 等待 ${snap.pendingApprovals.length}` : ""}
          {queuedCount > 0 ? ` · 排队 ${queuedCount}` : ""}
        </span>
        <button type="button" className={styles.refreshBtn} onClick={refresh} title="刷新">
          ⟳
        </button>
      </div>

      {/* T9-lite：今日用量（**可见指标**）。★ 它不是预算、也不是闸门 —— 超阈值不会停止任何任务，
          只把数字标成警示色。阈值写 <dasep home>/dasep-task-usage.json 的 dailyTokenThreshold。 */}
      {usage !== null ? (
        <div
          className={styles.usageLine}
          title={
            usage.available
              ? `输入 ${usage.input} · 输出 ${usage.output}（${usage.date}）。这是用量指标、不是预算：超阈值不会停止任何任务。阈值见 <dasep home>/dasep-task-usage.json`
              : "计量未挂上（DSH 未重启或桥未加载）—— 用量暂不可见，不影响任务本身。"
          }
        >
          <span className={`${styles.usageLabel} ${usage.exceeded ? styles.usageExceeded : ""}`}>
            {usage.available ? `今日用量 ${compactTokens(usage.total)} tok` : "今日用量 不可用"}
          </span>
          {usage.available && usage.threshold > 0 ? (
            <>
              <span className={styles.usageBar} aria-hidden>
                <span
                  className={`${styles.usageBarFill} ${usage.exceeded ? styles.usageBarFillOver : ""}`}
                  style={{ width: `${usagePct}%` }}
                />
              </span>
              <span className={styles.usagePct}>{usagePct}%</span>
            </>
          ) : null}
        </div>
      ) : null}

      {!snap.available ? (
        <div className={styles.degraded}>
          任务台账不可用（jobs 服务未就绪或桥未加载，重启 DSH 后生效）
          {snap.lastError ? <div className={styles.errLine}>{snap.lastError}</div> : null}
        </div>
      ) : null}

      {/* 桶一：运行中（按会话分组）+ 终态回看 */}
      <div className={styles.section}>
        {groups.length === 0 ? (
          <div className={styles.empty}>没有后台任务</div>
        ) : (
          groups.map((g) => (
            <div key={g.ownerId ?? "__system__"} className={styles.group}>
              {g.ownerId !== null ? (
                <button
                  type="button"
                  className={styles.groupTitle}
                  onClick={() => onOpenChat(g.ownerId as string)}
                  title="切换到该会话"
                >
                  {g.title}
                </button>
              ) : (
                <span className={styles.groupTitle}>{g.title}</span>
              )}
              {g.jobs.map((j) => (
                <JobRow key={j.id} job={j} canStop onOpenChat={onOpenChat} />
              ))}
            </div>
          ))
        )}
      </div>

      {/* 桶二：等待中（全局挂起审批）——推进力是人，不是 CPU，别和「运行中」混算。 */}
      {snap.pendingApprovals.length > 0 ? (
        <div className={styles.section}>
          <div className={styles.sectionTitle}>等待中（需要你处理）</div>
          {snap.pendingApprovals.map((a: ApprovalAskView) => (
            <button
              key={a.id}
              type="button"
              className={styles.pendingRow}
              onClick={() => {
                // T13 / 点任务行→定位 ToolCard：先登记一次性焦点（callId 命中才有效），再切会话。
                if (a.callId !== undefined) requestFocusTool(a.callId)
                onOpenChat(a.sessionId)
              }}
              title={a.reason}
            >
              <span className={`${styles.dot} ${styles.waiting}`} aria-hidden />
              <span className={styles.pendingTool}>{a.toolName}</span>
              {a.escalation && <span className={styles.pendingEscalation}>提权</span>}
              <span className={styles.pendingSession}>
                {titleByOwner.get(a.sessionId) ?? sessionDisplayTitle(a.sessionId)}
              </span>
            </button>
          ))}
        </div>
      ) : null}

      {/* 桶二·业务 HITL：跨天业务审核单（approval/ticket-list，单号 AP-xxx · 等待审批）。
          与上面的 approvalPending（回合内授权条）是两回事：单据已落盘，跨天可见。 */}
      {snap.approvalTickets.length > 0 ? (
        <div className={styles.section}>
          <div className={styles.sectionTitle}>业务审批（等待审核）</div>
          {snap.approvalTickets.map((t: ApprovalTask) => (
            <div key={t.taskId} className={styles.ticketItem}>
              <div className={styles.ticketRow}>
                <button
                  type="button"
                  className={styles.pendingRow}
                  onClick={() => {
                    if (t.callId !== undefined) requestFocusTool(t.callId)
                    onOpenChat(t.sessionId)
                  }}
                  title={t.argsSummary ?? t.toolName}
                >
                  <span className={`${styles.dot} ${styles.waiting}`} aria-hidden />
                  <span className={styles.pendingTool}>{t.ticketCode}</span>
                  <span className={styles.pendingSession}>{t.business?.title ?? t.toolName}</span>
                </button>
                <span className={styles.ticketActions}>
                  <button
                    type="button"
                    className={styles.ticketApprove}
                    disabled={ticketBusy !== null}
                    onClick={() => void decideTicket(t.taskId, true)}
                  >
                    {ticketBusy === t.taskId ? "处理中" : "通过"}
                  </button>
                  <button
                    type="button"
                    className={styles.ticketReject}
                    disabled={ticketBusy !== null}
                    onClick={() => void decideTicket(t.taskId, false)}
                  >
                    驳回
                  </button>
                </span>
              </div>
              {/* 「会改成什么」——审批人不用去猜 patch（diff 由闸门在建单时算好） */}
              {t.diff !== undefined ? (
                <div className={styles.ticketDiff}>
                  <span className={styles.ticketDiffBefore}>{t.diff.before}</span>
                  <span className={styles.ticketDiffArrow}>→</span>
                  <span className={styles.ticketDiffAfter}>{t.diff.after}</span>
                </div>
              ) : null}
            </div>
          ))}
          {ticketError !== null ? <div className={styles.ticketError}>{ticketError}</div> : null}
          {ticketEffect !== null ? (
            <div className={ticketEffect.ok ? styles.ticketEffect : styles.ticketError}>
              {ticketEffect.message}
            </div>
          ) : null}
          <div className={styles.ticketHint}>
            通过后系统会立即执行该操作并标记单据已处理（一次性，不会重复执行）；执行结果会显示在上方。
          </div>
        </div>
      ) : null}

      {/* 桶三：排队（T5 闸门）+ 闸门开关/上限 —— 超额不是拒绝，是等槽位。 */}
      <TaskGateQueue gate={snap.gate} titleOf={titleOf} onOpenChat={onOpenChat} />

      {/* 桶外：孤儿（T4 对账产物，重启丢失）。T10 的重跑在这里语义最干净 ——
          这些任务**从未跑完**，重跑 = 补一次没做完的活，不是重复执行已完成的事。 */}
      {snap.orphaned.length > 0 ? (
        <div className={styles.section}>
          <div className={styles.sectionTitle}>已中断（进程重启丢失，未跑完）</div>
          {snap.orphaned.map((o) => (
            <div key={o.id} className={styles.orphanRow}>
              <span className={`${styles.dot} ${styles.failed}`} aria-hidden />
              <span className={styles.jobLabel} title={o.label}>
                {o.label}
              </span>
              <span className={styles.orphanNote}>孤儿</span>
              <RerunButton
                src={{ kind: o.kind, label: o.label, status: o.status, orphaned: true }}
                ownerId={o.ownerId}
                onOpenChat={onOpenChat}
              />
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
