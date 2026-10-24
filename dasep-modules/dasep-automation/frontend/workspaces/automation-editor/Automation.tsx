import { useEffect, useState } from "react";
import styles from "./automation.module.scss";
import { ICONS, ConfirmDialog } from "@dasep-ai/component";
import AutomationEditDialog from "./components/AutomationEditDialog";
import AutomationRunDialog from "./components/AutomationRunDialog";
import { AlarmClock, AlarmClock28, PauseIcon, PlayIcon } from "./components/automationIcons";
import {
  EMPTY_FEATURES,
  describeFrequency,
  describeValidity,
  type AutomationForm,
  type AutomationItem,
} from "./services/automation.data";
import { getDefaultLogger } from "@dasep-ai/common";
import { useAutomationRpc, getModelSelection, type AutomationWire } from "./services/automation.rpc";

const log = getDefaultLogger("dasep-ui.automation");

/** epoch ms → 相对时间文案（列表行摘要）。 */
function formatUpdated(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
}

/** 后端 wire 条目 → UI 条目（id 用 automationId，updated 取相对时间，透传 revision 供乐观锁）。 */
function wireToItem(w: AutomationWire): AutomationItem {
  return {
    id: w.automationId,
    name: w.name,
    prompt: w.prompt,
    workspace: w.workspace,
    frequency: w.frequency,
    validity: w.validity,
    enabled: w.enabled,
    status: w.status,
    updated: formatUpdated(w.updatedAt),
    revision: w.revision,
  };
}

/**
 * 自动化页面（右侧工作区，非弹窗）。
 *
 * 数据全部走后端 RPC（dasep-automation channel）：挂载拉列表，创建 / 编辑 / 删除 /
 * 暂停恢复 分别调 create / update / remove / setEnabled。乐观锁 revision 随请求回传，
 * 冲突（版本不一致）后端抛错 → 记日志并保留本地，不静默覆盖。
 * 定时器执行（到点真正跑提示词）不在本阶段实现。
 */
export default function Automation() {
  const rpc = useAutomationRpc();
  const [items, setItems] = useState<AutomationItem[]>([]);
  /** 首屏拉列表中。 */
  const [loading, setLoading] = useState(true);
  /** 弹层：null = 关闭；{ item: null } = 创建；{ item } = 编辑该条。 */
  const [dialog, setDialog] = useState<{ item: AutomationItem | null } | null>(null);
  const [deleting, setDeleting] = useState<AutomationItem | null>(null);
  /** 执行历史弹窗：非空 = 打开该自动化的执行记录。 */
  const [history, setHistory] = useState<AutomationItem | null>(null);
  /** 会话内「立即运行」中任务：automationId → runId（用于停止按钮）。 */
  const [running, setRunning] = useState<ReadonlyMap<string, string>>(new Map());

  // 挂载时拉一次列表（取消竞态保护：卸载后不再 setState）
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    rpc
      .list()
      .then((list) => {
        if (!cancelled) setItems(list.map(wireToItem));
      })
      .catch((err) => {
        log.error("加载自动化列表失败", {
          op: "list",
          where: "pages/automation/Automation.tsx#useEffect",
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [rpc]);

  /** 保存（创建 / 编辑共用）。 */
  const save = async (form: AutomationForm) => {
    const editing = dialog?.item;
    const patch = {
      name: form.name,
      prompt: form.prompt,
      workspace: form.workspace,
      frequency: form.frequency,
      validity: form.validity,
    };
    try {
      if (editing) {
        // 编辑：带 revision 乐观锁
        await rpc.update({
          automationId: editing.id,
          patch,
          expectedRevision: editing.revision ?? 0,
        });
        const fresh = await rpc.get(editing.id);
        setItems((prev) => prev.map((it) => (it.id === editing.id ? wireToItem(fresh) : it)));
      } else {
        // 创建
        const created = await rpc.create(form);
        setItems((prev) => [wireToItem(created), ...prev]);
      }
      setDialog(null);
    } catch (err) {
      log.error(editing ? "更新自动化失败" : "创建自动化失败", {
        op: editing ? "update" : "create",
        where: "pages/automation/Automation.tsx#save",
        id: editing?.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  /** 暂停 / 恢复：走 setEnabled（enabled 取反），revision 乐观锁。 */
  const toggle = async (item: AutomationItem) => {
    try {
      await rpc.setEnabled({
        automationId: item.id,
        enabled: !item.enabled,
        expectedRevision: item.revision ?? 0,
      });
      setItems((prev) =>
        prev.map((it) =>
          it.id === item.id
            ? { ...it, enabled: !it.enabled, updated: "刚刚", revision: (it.revision ?? 0) + 1 }
            : it,
        ),
      );
    } catch (err) {
      log.error(item.enabled ? "暂停自动化失败" : "恢复自动化失败", {
        op: "setEnabled",
        where: "pages/automation/Automation.tsx#toggle",
        id: item.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  /** 立即运行：调 run（provider/model 与聊天历史翻译/摘要一致），记录 runId 以支持停止。 */
  const runNow = async (item: AutomationItem) => {
    try {
      const sel = getModelSelection();
      const run = await rpc.run({
        automationId: item.id,
        provider: sel?.provider,
        model: sel?.model,
      });
      setRunning((prev) => new Map(prev).set(item.id, run.runId));
      setItems((prev) =>
        prev.map((it) => (it.id === item.id ? { ...it, status: "running", updated: "刚刚" } : it)),
      );
    } catch (err) {
      log.error("立即运行失败", {
        op: "run",
        where: "pages/automation/Automation.tsx#runNow",
        id: item.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  /** 停止：拿该条在跑的 runId → runCancel。 */
  const stopRun = async (item: AutomationItem) => {
    const runId = running.get(item.id);
    if (!runId) return;
    try {
      await rpc.runCancel(runId);
      setRunning((prev) => {
        const next = new Map(prev);
        next.delete(item.id);
        return next;
      });
      setItems((prev) =>
        prev.map((it) => (it.id === item.id ? { ...it, status: "idle", updated: "刚刚" } : it)),
      );
    } catch (err) {
      log.error("停止运行失败", {
        op: "runCancel",
        where: "pages/automation/Automation.tsx#stopRun",
        id: item.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  /** 删除：确认框回调。若该条正在执行，先停止本次运行，再删除。 */
  const removeItem = async (item: AutomationItem) => {
    try {
      const runId = running.get(item.id);
      if (runId) {
        await rpc.runCancel(runId);
        setRunning((prev) => {
          const next = new Map(prev);
          next.delete(item.id);
          return next;
        });
      }
      await rpc.remove(item.id);
      setItems((prev) => prev.filter((it) => it.id !== item.id));
      setDeleting(null);
    } catch (err) {
      log.error("删除自动化失败", {
        op: "remove",
        where: "pages/automation/Automation.tsx#removeItem",
        id: item.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const statusText = (it: AutomationItem) => (!it.enabled ? "已暂停" : "运行中");

  return (
    <div className={styles.auPage}>
      {items.length === 0 && !loading ? (
        /* ===== 空态：居中大闹钟 + 标题 + 本地话术 + 按钮 + 三条特性 ===== */
        <div className={styles.auEmpty}>
          <div className={styles.auEmptyIcon}>
            <AlarmClock />
          </div>
          <div className={styles.auEmptyTitle}>创建第一个自动化</div>
          <div className={styles.auEmptyDesc}>
            让重复工作自动完成 —— 运行在本地，无需服务器，数据不出域。
          </div>
          <button
            type="button"
            className={styles.auEmptyBtn}
            onClick={() => setDialog({ item: null })}
          >
            {ICONS["plus"]}创建第一个自动化
          </button>
          <div className={styles.auFeatures}>
            {EMPTY_FEATURES.map((f) => (
              <div key={f.title} className={styles.auFeat}>
                <span className={styles.auFeatIc}>{ICONS["check"]}</span>
                <span className={styles.auFeatMain}>
                  <span className={styles.auFeatTitle}>{f.title}</span>
                  <span className={styles.auFeatDesc}>{f.desc}</span>
                </span>
              </div>
            ))}
          </div>
        </div>
      ) : (
        /* ===== 列表态：头部创建按钮在右上角 ===== */
        <>
          <div className={styles.auHead}>
            <div>
              <div className={styles.auTitle}>我的自动化</div>
              <div className={styles.auCount}>
                {loading ? "加载中…" : `共 ${items.length} 条 · 均运行在本机`}
              </div>
            </div>
            <button
              type="button"
              className={styles.auCreate}
              onClick={() => setDialog({ item: null })}
            >
              {ICONS["plus"]}创建
            </button>
          </div>

          <div className={styles.auList}>
            {items.map((it) => (
              <div
                key={it.id}
                className={styles.auRow}
                onClick={() => setDialog({ item: it })}
              >
                <span className={styles.auRowIc}>
                  <AlarmClock28 />
                </span>
                <span className={styles.auRowMain}>
                  <span className={styles.auRowName}>{it.name}</span>
                  <span className={styles.auRowMeta}>
                    {describeFrequency(it.frequency)} · {describeValidity(it.validity)} ·{" "}
                    {it.updated}
                  </span>
                </span>

                {/* 默认显示状态；悬浮时替换为 暂停/恢复 + 删除 */}
                <span
                  className={
                    it.enabled
                      ? `${styles.auSt} ${styles.auStOn}`
                      : `${styles.auSt} ${styles.auStOff}`
                  }
                >
                  <span className={it.enabled ? styles.auStDotOn : styles.auStDotOff} />
                  {statusText(it)}
                </span>

                <span className={styles.auHover}>
                  <button
                    type="button"
                    className={styles.auHoverBtn}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (running.has(it.id) || it.status === "running") stopRun(it);
                      else runNow(it);
                    }}
                  >
                    {running.has(it.id) || it.status === "running" ? "停止" : "立即运行"}
                  </button>
                  <button
                    type="button"
                    className={styles.auHoverBtn}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggle(it);
                    }}
                  >
                    {it.enabled ? <PauseIcon /> : <PlayIcon />}
                    {it.enabled ? "暂停" : "开始"}
                  </button>
                  <button
                    type="button"
                    className={styles.auHoverBtn}
                    onClick={(e) => {
                      e.stopPropagation();
                      setHistory(it);
                    }}
                  >
                    执行记录
                  </button>
                  <button
                    type="button"
                    className={`${styles.auHoverBtn} ${styles.auHoverDanger}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      setDeleting(it);
                    }}
                  >
                    {ICONS["trash"]}
                    删除
                  </button>
                </span>
              </div>
            ))}
          </div>
        </>
      )}

      {dialog !== null && (
        <AutomationEditDialog
          initial={dialog.item}
          onSubmit={save}
          onClose={() => setDialog(null)}
        />
      )}

      {deleting !== null && (
        <ConfirmDialog
          title="删除自动化"
          description={
            running.has(deleting.id) || deleting.status === "running"
              ? `「${deleting.name}」正在执行。删除前将先停止本次运行，再移除该自动化，此操作不可撤销。`
              : `确定删除「${deleting.name}」吗？删除后该条不再运行，此操作不可撤销。`
          }
          confirmText="删除"
          danger
          onConfirm={() => {
            log.debug("删除自动化", {
              op: "remove",
              where: "pages/automation/Automation.tsx#delete",
              fields: { id: deleting.id, name: deleting.name },
            });
            removeItem(deleting);
          }}
          onCancel={() => setDeleting(null)}
        />
      )}

      {history !== null && (
        <AutomationRunDialog
          automationId={history.id}
          automationName={history.name}
          onClose={() => setHistory(null)}
        />
      )}
    </div>
  );
}
