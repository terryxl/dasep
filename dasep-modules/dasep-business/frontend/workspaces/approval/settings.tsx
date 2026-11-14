/**
 * 业务审批 —— 「业务系统」设置页的二级子页（插件化，**仅 SaaS 部署出现**）。
 *
 * ## 为什么本地没有这一页
 *
 * 本地单机里用户就是数据主人，写操作不需要人工点头（权限不足仍由闸门拦）；审批单那套
 * 是 SaaS 的企业合规要求。二级导航由 `BusinessSystemSettings` 依据 `business/deployment`
 * 的返回值决定是否渲染本页 —— 与后台闸门同一个模式函数，不会出现「页面说要批、闸门放行」。
 *
 * ## 数据
 *
 * - 清单：`business/approvalList`（`scope=pending` 待我审批 / `scope=recent` 最近处理）；
 * - 裁决：`dasep.business.approval/ticket/respond`（同意 → effect-runner 自动执行被拦动作）；
 * - 撤回：`dasep.business.approval/ticket/revoke`（发起人取消自己的 pending 单）。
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
  systemList: "dasep-business/business/systemList",
  respond: "dasep.business.approval/ticket/respond",
  revoke: "dasep.business.approval/ticket/revoke",
} as const;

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
  const [systemId, setSystemId] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");

  const load = useCallback(() => {
    setLoading(true);
    const rpc = createDshRpc();
    void Promise.all([
      rpc.call<{ tickets?: TicketDto[] }>(RPC.approvalList, { scope: "pending" }),
      rpc.call<{ tickets?: TicketDto[] }>(RPC.approvalList, { scope: "recent", limit: 30 }),
      rpc.call<{ systems?: SystemBrief[] }>(RPC.systemList),
    ])
      .then(([p, r, s]) => {
        setPending(p?.tickets ?? []);
        // 最近处理里去掉 pending，避免与上一段重复
        setRecent((r?.tickets ?? []).filter((t) => t.status !== "pending"));
        setSystems((s?.systems ?? []).map((x) => ({ id: x.id, name: x.name })));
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
        <span className={`${styles.sysSt} ${t.status === "pending" ? styles.stWarn : t.status === "approved" ? styles.stOk : styles.stOff}`}>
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
    </>
  );
}
