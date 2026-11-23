/**
 * 业务审批 —— 「业务系统」设置页的二级子页（**本地与 SaaS 都渲染**）。
 *
 * ## 本地为什么要这一页
 *
 * 2026-11-19 起本地写操作也走同一套「授权 → 策略 → 建单」，2026-11-20 起策略来自
 * `config/business-approval.json`（`approver.resolve = user:current`，即**自己审自己**）。
 * 页面若按 `saasOnly` 隐藏，用户会看到"已提交审核（单号 AP-…）"却没有任何地方能批 —— 死链。
 *
 * 部署形态差异只剩文案与执行侧（`executeLocal` / 云端 effect-runner），清单与裁决 RPC 完全相同。
 *
 * ## 数据
 *
 * - 清单：`business/approvalList`（`scope=pending` 待我审批 / `scope=recent` 最近处理）；
 * - 裁决：`dasep.business.approval/ticket/respond`（同意 → effect-runner 自动执行被拦动作）；
 * - 撤回：`dasep.business.approval/ticket/revoke`（发起人取消自己的 pending 单）；
 * - 规则：`business/approvalPolicy`（**只读**摘要：来源 / 配置文件路径 / 版本戳 / 规则清单）。
 *
 * ## 本页的定位（2026-11-23 收敛）
 *
 * 全量审批工作台（待我审批 / 我发起的 / 审批历史）在顶栏「审批中心」页；右上角任务中心是
 * 轻量提醒 + 快捷裁决。本页只做两件事：**这套规则长什么样（只读，本地用户照路径手改即生效）**
 * 与 **我的待办**，避免四处都长得像审批中心。
 *
 * 本页不自带页头（一级标题「业务系统」与二级导航由外层容器统一渲染）。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { createDshRpc } from "@dasep-ai/common";
import { settingsStyles } from "@dasep-ai/component";
import styles from "../business-system/business-system.module.scss";

// 与 backend/src/business-rpc.ts / approval-channel.ts 同源（模块内约定）。
const RPC = {
  deployment: "dasep-business/business/deployment",
  approvalList: "dasep-business/business/approvalList",
  approvalPolicy: "dasep-business/business/approvalPolicy",
  systemList: "dasep-business/business/systemList",
  respond: "dasep.business.approval/ticket/respond",
  revoke: "dasep.business.approval/ticket/revoke",
  approvalAudit: "dasep-business/business/approvalAuditRecent",
} as const;

/** 一条拒绝留痕（`<数据根>/logs/business-approval-audit.log` 的 JSONL 行）。 */
interface AuditRecordDto {
  t: string;
  decision: "block" | "unauthorized" | "judge-error";
  toolId: string;
  table: string;
  op: string;
  id?: string;
  ruleId?: string;
  userId?: string;
  mode: "local" | "saas";
  reason: string;
}

const DECISION_LABEL: Record<AuditRecordDto["decision"], string> = {
  block: "策略拒绝",
  unauthorized: "无权限",
  "judge-error": "判定失败（fail-closed）",
};

const OP_LABEL: Record<string, string> = { create: "新建", update: "修改", delete: "删除" };

/** 审批单 DTO（与 backend `ApprovalTicketDto` 同形状）。 */
interface TicketDto {
  taskId: string;
  ticketCode: string;
  status: string;
  taskKind: string;
  toolName: string;
  risk: string;
  title: string;
  businessId: string;
  systemId: string;
  systemName: string;
  diff: { before: string; after: string } | null;
  argsSummary: string;
  askedAt: number;
  expiresAt: string;
  sessionId: string;
  decision: { outcome: string; by: string; at: string; comment: string } | null;
}

interface SystemBrief {
  id: string;
  name: string;
}

/** 规则摘要（`business/approvalPolicy` 回；只读展示）。 */
interface PolicySummary {
  mode: string;
  source: "config-file" | "builtin" | "cloud";
  filePath: string;
  fileExists: boolean;
  updatedAt?: number;
  revision: string;
  policyRevision: string;
  defaultAction: string;
  identity: { userId?: string; userName: string; roles: readonly string[] };
  fallback: string;
  defaults: readonly { verb: string; decision: string; approver: string; risk: string }[];
  rules: readonly {
    ruleId: string;
    layer: string;
    action: string;
    verb: readonly string[];
    risk: readonly string[];
    reason: string;
    approver: string;
  }[];
}

const SOURCE_LABEL: Record<PolicySummary["source"], string> = {
  "config-file": "本地配置文件",
  builtin: "内置默认（配置文件缺失）",
  cloud: "云端下发",
};

const VERB_LABEL: Record<string, string> = {
  query: "查询",
  create: "新增",
  update: "修改",
  delete: "删除",
  export: "导出",
  approve: "审批",
  exec: "执行",
};

const ACTION_LABEL: Record<string, string> = {
  pass: "放行",
  approve: "需审批",
  block: "拒绝",
  redact: "脱敏",
  limit: "截断",
};

const STATUS_LABEL: Record<string, string> = {
  pending: "待审批",
  approved: "已通过",
  rejected: "已驳回",
  transferred: "已转交",
  expired: "已过期",
};

const RISK_LABEL: Record<string, string> = {
  low: "低风险",
  medium: "中风险",
  high: "高风险",
};

/** 被拦动作的人话：`sys-a.voucher.update` → 「修改 · sys-a.voucher」。 */
function opLabel(toolName: string): string {
  const parts = toolName.split(".");
  const op = parts[parts.length - 1] ?? toolName;
  const verb = op === "update" ? "修改" : op === "delete" ? "删除" : op;
  const table = parts.length > 1 ? parts.slice(0, -1).join(".") : "";
  return table === "" ? toolName : `${verb} · ${table}`;
}

function timeText(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  return new Date(ms).toLocaleString("zh-CN", { hour12: false });
}

export default function ApprovalSettings() {
  const [pending, setPending] = useState<TicketDto[]>([]);
  const [recent, setRecent] = useState<TicketDto[]>([]);
  const [systems, setSystems] = useState<SystemBrief[]>([]);
  const [policy, setPolicy] = useState<PolicySummary | null>(null);
  const [policyOpen, setPolicyOpen] = useState(false);
  const [systemId, setSystemId] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  /** 拒绝留痕（只读；来自审计日志文件，不建单所以不在审批单里） */
  const [blocked, setBlocked] = useState<AuditRecordDto[]>([]);
  const [auditFile, setAuditFile] = useState("");

  const load = useCallback(() => {
    setLoading(true);
    const rpc = createDshRpc();
    void Promise.all([
      rpc.call<{ tickets?: TicketDto[] }>(RPC.approvalList, { scope: "pending" }),
      rpc.call<{ tickets?: TicketDto[] }>(RPC.approvalList, { scope: "recent", limit: 30 }),
      rpc.call<{ systems?: SystemBrief[] }>(RPC.systemList),
      rpc.call<PolicySummary | { available?: false }>(RPC.approvalPolicy),
      // 拒绝留痕：旧进程还没这个方法 ⇒ 取不到就空列表（不影响上面的审批单）
      rpc
        .call<{ filePath?: string; records?: AuditRecordDto[] }>(RPC.approvalAudit, { limit: 50 })
        .catch(() => null),
    ])
      .then(([p, r, s, pi, au]) => {
        setPending(p?.tickets ?? []);
        // 最近处理里去掉 pending，避免与上一段重复
        setRecent((r?.tickets ?? []).filter((t) => t.status !== "pending"));
        setSystems((s?.systems ?? []).map((x) => ({ id: x.id, name: x.name })));
        // 规则摘要取不到（旧进程还没这个方法）= 不展示，不报错（审批清单不受影响）
        setPolicy(pi !== null && "source" in pi && pi.source !== undefined ? pi : null);
        setBlocked(Array.isArray(au?.records) ? au.records : []);
        setAuditFile(typeof au?.filePath === "string" ? au.filePath : "");
        setError("");
      })
      .catch((e: unknown) => setError(String((e as Error)?.message ?? e)))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  /** 系统过滤（'' = 全部）：只影响展示，重新取数交给 load 的缓存数据。 */
  const filter = useCallback(
    (list: TicketDto[]) => (systemId === "" ? list : list.filter((t) => t.systemId === systemId)),
    [systemId],
  );

  const act = async (taskId: string, approve: boolean) => {
    setBusy(taskId);
    try {
      const res = await createDshRpc().call<{ ok: boolean; error?: string }>(RPC.respond, { taskId, approve });
      if (res?.ok !== true) setError(res?.error ?? "裁决失败，请刷新后重试");
      else load();
    } catch (e) {
      setError(String((e as Error)?.message ?? e));
    } finally {
      setBusy("");
    }
  };

  const revoke = async (taskId: string) => {
    setBusy(taskId);
    try {
      const res = await createDshRpc().call<{ ok: boolean; error?: string }>(RPC.revoke, { taskId });
      if (res?.ok !== true) setError(res?.error ?? "撤回失败，请刷新后重试");
      else load();
    } catch (e) {
      setError(String((e as Error)?.message ?? e));
    } finally {
      setBusy("");
    }
  };

  const pendingList = useMemo(() => filter(pending), [filter, pending]);
  const recentList = useMemo(() => filter(recent), [filter, recent]);

  const card = (t: TicketDto, actionable: boolean) => (
    <div className={styles.apCard} key={t.taskId}>
      <div className={styles.apHd}>
        <span className={styles.apCode}>{t.ticketCode}</span>
        <span className={styles.apTitle}>{t.title !== "" ? t.title : opLabel(t.toolName)}</span>
        <span className={`${styles.sysSt} ${t.status === "pending" ? styles.stWarn : t.status === "approved" ? styles.stOk : t.status === "expired" ? styles.stExp : styles.stOff}`}>
          {STATUS_LABEL[t.status] ?? t.status}
        </span>
      </div>
      <div className={styles.apMeta}>
        {opLabel(t.toolName)}
        {t.systemName !== "" ? ` · ${t.systemName}` : t.systemId !== "" ? ` · ${t.systemId}` : ""}
        {t.risk !== "" ? ` · ${RISK_LABEL[t.risk] ?? t.risk}` : ""}
        {t.businessId !== "" ? ` · 单据 ${t.businessId}` : ""}
      </div>
      {t.diff !== null && (
        <div className={styles.apDiff}>
          {t.diff.before !== "" ? `原值：${t.diff.before}` : ""}
          {t.diff.before !== "" && t.diff.after !== "" ? "　→　" : ""}
          {t.diff.after !== "" ? `新值：${t.diff.after}` : ""}
        </div>
      )}
      <div className={styles.apMeta}>
        发起 {timeText(t.askedAt)}
        {t.status === "pending" ? ` · 到期 ${t.expiresAt}` : ""}
        {t.decision !== null ? ` · ${t.decision.by} 于 ${t.decision.at} ${t.decision.comment !== "" ? `（${t.decision.comment}）` : ""}` : ""}
      </div>
      {actionable && (
        <div className={styles.apActions}>
          <button
            type="button"
            className={styles.miniBtn}
            disabled={busy === t.taskId}
            onClick={() => void act(t.taskId, true)}
          >
            {busy === t.taskId ? "处理中…" : "同意"}
          </button>
          <button
            type="button"
            className={`${styles.miniBtn} ${styles.miniDanger}`}
            disabled={busy === t.taskId}
            onClick={() => void act(t.taskId, false)}
          >
            驳回
          </button>
          <button
            type="button"
            className={styles.miniBtn}
            disabled={busy === t.taskId}
            onClick={() => void revoke(t.taskId)}
          >
            撤回
          </button>
        </div>
      )}
    </div>
  );

  return (
    <>
      {/* 规则摘要（只读）：本地用户照文件路径手改即生效，页面不提供编辑 —— 避免"两套配置入口" */}
      {policy !== null && (
        <div className={styles.polCard}>
          <div className={styles.apHd}>
            <span className={styles.polTag}>{SOURCE_LABEL[policy.source]}</span>
            <span className={styles.apTitle}>审批规则</span>
            <span className={styles.apCode}>v{policy.policyRevision.slice(0, 10)}</span>
            <button
              type="button"
              className={styles.miniBtn}
              style={{ marginLeft: "auto" }}
              onClick={() => setPolicyOpen((v) => !v)}
            >
              {policyOpen ? "收起规则" : `展开规则（${policy.rules.length} 条）`}
            </button>
          </div>
          <div className={styles.apMeta}>
            审核人：{policy.identity.userName || policy.identity.userId || "未配置"}
            {" · "}未命中默认{ACTION_LABEL[policy.defaultAction] ?? policy.defaultAction}
            {policy.fallback !== ""
              ? ` · 未列出的写类 ${ACTION_LABEL[policy.fallback] ?? policy.fallback}`
              : ""}
            {policy.source !== "cloud" ? "（本地＝本人审核）" : ""}
          </div>
          <div className={styles.apCode}>
            配置文件：{policy.filePath}
            {policy.fileExists
              ? `（${timeText(policy.updatedAt ?? 0)} 修改，改动下一次判定即生效，无需重启）`
              : "（尚不存在，当前用内置默认）"}
          </div>
          {policyOpen && (
            <div className={styles.polRules}>
              {policy.rules.map((r) => (
                <div className={styles.polRule} key={r.ruleId}>
                  <span className={styles.apCode}>
                    {r.layer} · {r.ruleId}
                  </span>
                  <span>
                    {r.verb.length > 0
                      ? r.verb.map((v) => VERB_LABEL[v] ?? v).join(" / ")
                      : "任意动作"}
                    {r.risk.length > 0 ? ` · ${r.risk.join(" / ")}` : ""}
                    {" → "}
                    {ACTION_LABEL[r.action] ?? r.action}
                    {r.approver !== "" ? ` · ${r.approver}` : ""}
                  </span>
                </div>
              ))}
              {policy.defaults.length > 0 && (
                <div className={styles.apGroupTitle}>按动作默认</div>
              )}
              {policy.defaults.map((d) => (
                <div className={styles.polRule} key={`d-${d.verb}`}>
                  <span className={styles.apCode}>{d.verb}</span>
                  <span>
                    {VERB_LABEL[d.verb] ?? d.verb} → {ACTION_LABEL[d.decision] ?? d.decision}
                    {d.approver !== "" ? ` · ${d.approver}` : ""}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <div className={styles.apToolbar}>
        <span className={styles.apToolbarHd}>待我审批 {pendingList.length} 单</span>
        <select
          className={settingsStyles.select}
          style={{ marginLeft: "auto", width: 180 }}
          value={systemId}
          onChange={(e) => setSystemId(e.target.value)}
          aria-label="按业务系统过滤"
        >
          <option value="">全部系统</option>
          {systems.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </div>

      {error !== "" && <div className={styles.emptyBox}>读取失败：{error}</div>}

      <div className={styles.apList}>
        {loading ? (
          <div className={styles.emptyBox}>正在读取审批单…</div>
        ) : pendingList.length === 0 && recentList.length === 0 ? (
          <div className={styles.emptyBox}>暂无审批单。</div>
        ) : (
          <>
            {pendingList.length > 0 && (
              <>
                <div className={styles.apGroupTitle}>待我审批</div>
                {pendingList.map((t) => card(t, true))}
              </>
            )}
            {recentList.length > 0 && (
              <>
                <div className={styles.apGroupTitle}>最近处理</div>
                {recentList.map((t) => card(t, false))}
              </>
            )}
          </>
        )}
      </div>

      {/* 拒绝留痕（只读）：直接拒绝 / 无权限 / 判定失败都不建单，只在审计日志里留一行 */}
      {blocked.length > 0 && (
        <div className={styles.polCard}>
          <div className={styles.apHd}>
            <span className={`${styles.sysSt} ${styles.stOff}`}>拒绝留痕</span>
            <span className={styles.apTitle}>最近被拒绝 {blocked.length} 条</span>
            <span className={styles.apCode}>不建单 · 仅审计</span>
          </div>
          {auditFile !== "" && (
            <div className={styles.apMeta}>
              审计日志：{auditFile}（只追加、不自动清理；想清空直接删这个文件即可）
            </div>
          )}
          {blocked.map((b, i) => (
            <div className={styles.polRule} key={`${b.t}-${i}`}>
              <span className={styles.apCode}>{timeText(Date.parse(b.t) || 0)}</span>
              <span>
                {DECISION_LABEL[b.decision] ?? b.decision}
                {" · "}
                {OP_LABEL[b.op] ?? b.op} {b.table}
                {b.id !== undefined && b.id !== "" ? ` #${b.id}` : ""}
                {b.userId !== undefined && b.userId !== "" ? ` · ${b.userId}` : ""}
                {b.reason !== "" ? ` · ${b.reason}` : ""}
                {b.ruleId !== undefined && b.ruleId !== "" ? ` · ${b.ruleId}` : ""}
              </span>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
