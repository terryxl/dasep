import { useEffect, useState } from "react";
import { Overlay, ICONS, ConfirmDialog } from "dasep-component";
import styles from "../automation.module.scss";
import { getDefaultLogger } from "dasep-common";
import {
  useAutomationRpc,
  type AutomationRunWire,
} from "../services/automation.rpc";

const log = getDefaultLogger("dasep-ui.automation.run");

/** epoch ms → 相对时间文案（历史行摘要）。 */
function formatWhen(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
}

/** epoch ms → 完整日期时间（详情展示）。 */
function formatFull(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

const TRIGGER_TEXT: Record<AutomationRunWire["triggerType"], string> = {
  manual: "手动",
  schedule: "定时",
};
const STATUS_TEXT: Record<AutomationRunWire["status"], string> = {
  running: "执行中",
  success: "成功",
  error: "失败",
};

/** 单条执行记录详情（查看弹窗）。 */
function RunDetail({
  run,
  onClose,
}: {
  run: AutomationRunWire;
  onClose: () => void;
}) {
  const row = (label: string, value: string) => (
    <div
      style={{
        display: "flex",
        gap: 12,
        padding: "6px 0",
        borderBottom: "1px solid rgba(0,0,0,0.06)",
        fontSize: 13,
      }}
    >
      <span style={{ width: 84, flexShrink: 0, color: "#8a8f99" }}>{label}</span>
      <span style={{ wordBreak: "break-all", whiteSpace: "pre-wrap" }}>{value || "—"}</span>
    </div>
  );
  return (
    <Overlay>
      <div
        className={`${styles.auDlPanel} ${styles.auRunPanel}`}
        role="dialog"
        aria-modal="true"
        aria-label="执行记录详情"
      >
        <div className={`${styles.auDlHead} ${styles.auRunHead}`}>
          <span className={styles.auDlDot} />
          <span className={styles.auDlTitle}>执行记录详情</span>
          <button className={styles.auDlClose} aria-label="关闭" onClick={onClose}>
            {ICONS["x"]}
          </button>
        </div>
        <div className={`${styles.auDlBody} ${styles.auRunBody}`}>
          {row("执行 ID", run.runId)}
          {row("触发方式", TRIGGER_TEXT[run.triggerType])}
          {row("结果", STATUS_TEXT[run.status])}
          {row("开始时间", formatFull(run.startedAt))}
          {run.finishedAt !== undefined && row("结束时间", formatFull(run.finishedAt))}
          {run.durationMs !== undefined && row("耗时", formatDuration(run.durationMs))}
          {run.output !== undefined && row("执行结果", run.output)}
          {run.error !== undefined && row("错误信息", run.error)}
        </div>
      </div>
    </Overlay>
  );
}

/**
 * AutomationRunDialog —— 某自动化的执行历史弹窗。
 *
 * 列表每行 hover 显示「查看 / 删除」；「查看」弹出单条详情（嵌套 Overlay），
 * 「删除」先确认再调 runRemove 并就地刷新。数据走 dasep-automation channel 的
 * runList / runGet / runRemove。
 */
export default function AutomationRunDialog({
  automationId,
  automationName,
  onClose,
}: {
  automationId: string;
  automationName: string;
  onClose: () => void;
}) {
  const rpc = useAutomationRpc();
  const [runs, setRuns] = useState<AutomationRunWire[]>([]);
  const [loading, setLoading] = useState(true);
  /** 查看中的单条（非空 → 弹详情）。 */
  const [detail, setDetail] = useState<AutomationRunWire | null>(null);
  /** 待删除确认的单条。 */
  const [deleting, setDeleting] = useState<AutomationRunWire | null>(null);

  const load = () => {
    setLoading(true);
    rpc
      .runList({ automationId })
      .then((list) => setRuns(list))
      .catch((err) =>
        log.error("加载执行记录失败", {
          op: "runList",
          where: "components/AutomationRunDialog.tsx#load",
          id: automationId,
          error: err instanceof Error ? err.message : String(err),
        }),
      )
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    rpc
      .runList({ automationId })
      .then((list) => {
        if (!cancelled) setRuns(list);
      })
      .catch((err) => {
        log.error("加载执行记录失败", {
          op: "runList",
          where: "components/AutomationRunDialog.tsx#useEffect",
          id: automationId,
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [rpc, automationId]);

  const removeRun = async (run: AutomationRunWire) => {
    try {
      await rpc.runRemove(run.runId);
      setRuns((prev) => prev.filter((r) => r.runId !== run.runId));
      setDeleting(null);
    } catch (err) {
      log.error("删除执行记录失败", {
        op: "runRemove",
        where: "components/AutomationRunDialog.tsx#removeRun",
        id: run.runId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  return (
    <Overlay>
      <div
        className={`${styles.auDlPanel} ${styles.auRunPanel}`}
        role="dialog"
        aria-modal="true"
        aria-label={`执行记录 ${automationName}`}
      >
        <div className={`${styles.auDlHead} ${styles.auRunHead}`}>
          <span className={styles.auDlDot} />
          <span className={styles.auDlTitle}>执行记录 · {automationName}</span>
          <button className={styles.auDlClose} aria-label="关闭" onClick={onClose}>
            {ICONS["x"]}
          </button>
        </div>

        <div className={`${styles.auDlBody} ${styles.auRunBody}`}>
          {loading ? (
            <div style={{ color: "#8a8f99", fontSize: 13, padding: "20px 0", textAlign: "center" }}>
              加载中…
            </div>
          ) : runs.length === 0 ? (
            <div style={{ color: "#8a8f99", fontSize: 13, padding: "24px 0", textAlign: "center" }}>
              暂无执行记录 —— 自动化运行后会在这里留下历史。
            </div>
          ) : (
            <div>
              {runs.map((run) => (
                <div
                  key={run.runId}
                  className={styles.auRunRow}
                >
                  <span
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: "50%",
                      flexShrink: 0,
                      background:
                        run.status === "success"
                          ? "#3ecf8e"
                          : run.status === "error"
                            ? "#f54336"
                            : "#ffb020",
                    }}
                  />
                  <span style={{ flex: 1, minWidth: 0, fontSize: 13, color: "#2b2f36" }}>
                    <span style={{ marginRight: 8 }}>
                      {TRIGGER_TEXT[run.triggerType]}
                    </span>
                    <span style={{ color: "#8a8f99" }}>{STATUS_TEXT[run.status]}</span>
                    <span style={{ marginLeft: 8, color: "#a6abb4" }}>
                      {formatWhen(run.startedAt)}
                    </span>
                    {run.durationMs !== undefined && (
                      <span style={{ marginLeft: 8, color: "#a6abb4" }}>
                        · {formatDuration(run.durationMs)}
                      </span>
                    )}
                  </span>

                  {/* 行悬浮：查看 / 删除 */}
                  <span className={styles.auHover}>
                    <button
                      type="button"
                      className={styles.auHoverBtn}
                      onClick={(e) => {
                        e.stopPropagation();
                        setDetail(run);
                      }}
                    >
                      查看
                    </button>
                    <button
                      type="button"
                      className={`${styles.auHoverBtn} ${styles.auHoverDanger}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        setDeleting(run);
                      }}
                    >
                      {ICONS["trash"]}
                      删除
                    </button>
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {detail !== null && <RunDetail run={detail} onClose={() => setDetail(null)} />}

      {deleting !== null && (
        <ConfirmDialog
          title="删除执行记录"
          description={`确定删除这条「${TRIGGER_TEXT[deleting.triggerType]}」执行记录吗？此操作不可撤销。`}
          confirmText="删除"
          danger
          onConfirm={() => removeRun(deleting)}
          onCancel={() => setDeleting(null)}
        />
      )}
    </Overlay>
  );
}
