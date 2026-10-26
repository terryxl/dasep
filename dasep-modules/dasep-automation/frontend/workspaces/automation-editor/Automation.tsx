import { useEffect, useState } from "react";
import styles from "./automation.module.scss";
import { ICONS, ConfirmDialog } from "@dasep-ai/component";
import AutomationEditDialog from "./components/AutomationEditDialog";
import AutomationRunDialog from "./components/AutomationRunDialog";
import { AlarmClock, AlarmClock28, PlayIcon, StopIcon } from "./components/automationIcons";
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

/** 距下次执行的倒计时文案（红色提示「多长时间后执行」）；不可计算返回 null（不渲染）。 */
function describeNextRun(nextRunAt: number | undefined): string | null {
  if (nextRunAt === undefined || nextRunAt === null || !Number.isFinite(nextRunAt)) return null;
  const diff = nextRunAt - Date.now();
  if (diff <= 0) return null; // 已到期/已过期：调度器即将或正在执行，不显示倒计时
  const s = Math.floor(diff / 1000);
  if (s < 60) return `${s} 秒后执行`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分钟后执行`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} 小时后执行`;
  return `${Math.floor(h / 24)} 天后执行`;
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
    nextRunAt: w.nextRunAt,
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
  /** 删除确认弹窗：非空 = 正在等用户确认删除该条（仅停止状态可达）。 */
  const [deleting, setDeleting] = useState<AutomationItem | null>(null);
  /** 运行中删除被拦的提示弹窗：非空 = 该条正在执行，只能提示先停止（不给删除确认）。 */
  const [runningBlock, setRunningBlock] = useState<AutomationItem | null>(null);
  /** 执行历史弹窗：非空 = 打开该自动化的执行记录。 */
  const [history, setHistory] = useState<AutomationItem | null>(null);
  /** 页面级操作结果提示（成功/失败均可见；不静默）。 */
  const [msg, setMsg] = useState<{ text: string; kind: "ok" | "error" } | null>(null);

  /** 重新拉列表（操作成功后刷新，避免乐观 revision 漂移造成后续操作版本冲突）。 */
  const refreshItems = async () => {
    try {
      const list = await rpc.list();
      setItems(list.map(wireToItem));
    } catch (err) {
      log.error("刷新自动化列表失败", {
        op: "list",
        where: "pages/automation/Automation.tsx#refreshItems",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  /** 短暂展示页面提示（3.5s 后自动消失）。 */
  const flashMsg = (text: string, kind: "ok" | "error" = "error") => {
    setMsg({ text, kind });
    window.setTimeout(() => setMsg(null), 3500);
  };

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

  // 列表轮询：感知调度触发的执行（后端 status → running → 按钮显示「停止」）。
  useEffect(() => {
    const timer = window.setInterval(() => {
      refreshItems();
    }, 5000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rpc]);

  /** 保存（创建 / 编辑共用）。创建时没设频率/有效期 → 先调模型按任务描述生成，取模型返回值（失败回落默认）。保存成功后自动执行一次（调用大模型），列表行转圈直到完成。 */
  const save = async (
    form: AutomationForm,
    meta = { frequencyTouched: true, validityTouched: true },
  ) => {
    const { frequencyTouched, validityTouched } = meta;
    const editing = dialog?.item;
    const promptChanged = editing != null && editing.prompt !== form.prompt;
    const patch = {
      name: form.name,
      prompt: form.prompt,
      workspace: form.workspace,
      frequency: form.frequency,
      validity: form.validity,
    };
    try {
      if (editing) {
        // 编辑：内容变了 → 先停止（等模型重新生成频率后再执行中）；只改频率 → 保存后停→启
        const updatePatch: typeof patch & { enabled?: boolean } = { ...patch };
        if (promptChanged) updatePatch.enabled = false;
        await rpc.update({
          automationId: editing.id,
          patch: updatePatch,
          expectedRevision: editing.revision ?? 0,
        });
        const fresh = await rpc.get(editing.id);
        setItems((prev) => prev.map((it) => (it.id === editing.id ? wireToItem(fresh) : it)));
        setDialog(null);
        if (promptChanged) {
          flashMsg("已保存，正在重新生成执行频率…", "ok");
          void backfillAndEnable(fresh.automationId, form.prompt, meta, "执行频率已更新，任务执行中");
        } else if (fresh?.enabled) {
          // 只改频率：先停止再重启，让新频率立即生效
          try {
            await rpc.setEnabled({ automationId: fresh.automationId, enabled: false, expectedRevision: fresh.revision ?? 0 });
            const afterStop = await rpc.get(fresh.automationId);
            await rpc.setEnabled({
              automationId: fresh.automationId,
              enabled: true,
              expectedRevision: afterStop?.revision ?? 0,
            });
            const afterStart = await rpc.get(fresh.automationId);
            if (afterStart) {
              setItems((prev) => prev.map((it) => (it.id === fresh.automationId ? wireToItem(afterStart) : it)));
            }
            flashMsg("已保存，任务已按新频率重启", "ok");
          } catch (err) {
            log.error("保存后重启任务失败（保持停止）", {
              op: "restart",
              where: "pages/automation/Automation.tsx#save",
              id: fresh.automationId,
              error: err instanceof Error ? err.message : String(err),
            });
            flashMsg(`保存成功，但任务重启失败：${err instanceof Error ? err.message : String(err)}`);
          }
        } else {
          flashMsg("已保存（任务已停止）", "ok");
        }
      } else {
        // 创建：有频率 → 直接执行中；没频率 → 频率为空 + 已停止，后台模型生成后回填并执行中
        const created = await rpc.create({
          ...form,
          frequency: frequencyTouched ? form.frequency : null,
          enabled: frequencyTouched,
        });
        setItems((prev) => [wireToItem(created), ...prev]);
        setDialog(null);
        if (!frequencyTouched || !validityTouched) {
          flashMsg("已创建，正在生成执行频率…", "ok");
          void backfillAndEnable(created.automationId, form.prompt, meta, "执行频率已生成，任务执行中");
        } else {
          flashMsg("已创建，执行中", "ok");
        }
      }
    } catch (err) {
      log.error(editing ? "更新自动化失败" : "创建自动化失败", {
        op: editing ? "update" : "create",
        where: "pages/automation/Automation.tsx#save",
        id: editing?.id,
        error: err instanceof Error ? err.message : String(err),
      });
      flashMsg(`${editing ? "更新" : "创建"}失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  /**
   * 模型回填频率/有效期并开启执行：
   * 创建时未设频率 / 编辑时内容变了 → 保存（停止）后调模型按任务描述重新生成配置，
   * 成功后更新频率/有效期并置为执行中（enabled=true）。失败保持停止。
   */
  const backfillAndEnable = async (
    automationId: string,
    prompt: string,
    meta: { frequencyTouched: boolean; validityTouched: boolean },
    okMsg: string,
  ) => {
    try {
      const sel = getModelSelection();
      const res = await rpc.translate({
        text: prompt,
        provider: sel?.provider,
        model: sel?.model,
      });
      const patch: Record<string, unknown> = {};
      if (res.ok && res.value) {
        if (!meta.frequencyTouched && res.value.frequency) patch.frequency = res.value.frequency;
        if (!meta.validityTouched && res.value.validity) patch.validity = res.value.validity;
      } else if (res.draft) {
        if (!meta.frequencyTouched && res.draft.frequency) patch.frequency = res.draft.frequency;
        if (!meta.validityTouched && res.draft.validity) patch.validity = res.draft.validity;
      }
      let cur = await rpc.get(automationId);
      const rev = cur?.revision ?? 0;
      if (Object.keys(patch).length > 0) {
        await rpc.update({ automationId, patch, expectedRevision: rev });
        cur = await rpc.get(automationId);
      }
      await rpc.setEnabled({
        automationId,
        enabled: true,
        expectedRevision: cur?.revision ?? 0,
      });
      const fresh = await rpc.get(automationId);
      if (fresh) {
        setItems((prev) => prev.map((it) => (it.id === fresh.automationId ? wireToItem(fresh) : it)));
      }
      log.info("模型回填频率并开启执行", {
        op: "backfillAndEnable",
        where: "pages/automation/Automation.tsx#backfillAndEnable",
        automationId,
        fields: Object.keys(patch),
      });
      flashMsg(okMsg, "ok");
    } catch (err) {
      log.warn("模型生成执行频率失败，任务保持停止", {
        op: "backfillAndEnable",
        where: "pages/automation/Automation.tsx#backfillAndEnable",
        automationId,
        error: err instanceof Error ? err.message : String(err),
      });
      flashMsg("执行频率生成失败，任务保持已停止");
    }
  };

  /** 运行 = 启用任务（调度器到点自动触发）。带 revision 乐观锁。 */
  const startAutomation = async (item: AutomationItem) => {
    try {
      await rpc.setEnabled({
        automationId: item.id,
        enabled: true,
        expectedRevision: item.revision ?? 0,
      });
      setItems((prev) =>
        prev.map((it) => (it.id === item.id ? { ...it, enabled: true, updated: "刚刚" } : it)),
      );
      flashMsg(`已启动「${item.name}」，到点自动执行`, "ok");
      log.info("启动自动化", {
        op: "setEnabled",
        where: "pages/automation/Automation.tsx#startAutomation",
        id: item.id,
        enabled: true,
      });
      await refreshItems();
    } catch (err) {
      log.error("启动自动化失败", {
        op: "setEnabled",
        where: "pages/automation/Automation.tsx#startAutomation",
        id: item.id,
        enabled: true,
        error: err instanceof Error ? err.message : String(err),
      });
      flashMsg(`启动失败：${err instanceof Error ? err.message : String(err)}`);
      await refreshItems();
    }
  };

  /** 停止 = 停用任务：先取消正在跑的 run（如有），再 setEnabled(false)。带 revision 乐观锁。 */
  const stopAutomation = async (item: AutomationItem) => {
    let runId: string | undefined;
    try {
      const runs = await rpc.runList({ automationId: item.id, limit: 20 });
      const live = runs.find((r) => r.status === "running");
      if (live) runId = live.runId;
    } catch {
      /* 查不到就按没有运行处理 */
    }
    try {
      if (runId) {
        await rpc.runCancel(runId);
      }
      await rpc.setEnabled({
        automationId: item.id,
        enabled: false,
        expectedRevision: item.revision ?? 0,
      });
      setItems((prev) =>
        prev.map((it) => (it.id === item.id ? { ...it, enabled: false, updated: "刚刚" } : it)),
      );
      flashMsg(`已停止「${item.name}」`, "ok");
      log.info("停止自动化", {
        op: "setEnabled",
        where: "pages/automation/Automation.tsx#stopAutomation",
        id: item.id,
        enabled: false,
        cancelledRun: runId ?? null,
      });
      await refreshItems();
    } catch (err) {
      log.error("停止自动化失败", {
        op: "setEnabled",
        where: "pages/automation/Automation.tsx#stopAutomation",
        id: item.id,
        enabled: false,
        error: err instanceof Error ? err.message : String(err),
      });
      flashMsg(`停止失败：${err instanceof Error ? err.message : String(err)}`);
      await refreshItems();
    }
  };

  /** 删除：确认框回调。若该条正在执行，先停止本次运行，再删除。删除后重新拉列表。 */
  const removeItem = async (item: AutomationItem) => {
    try {
      if (item.status === "running") {
        try {
          const runs = await rpc.runList({ automationId: item.id, limit: 20 });
          const live = runs.find((r) => r.status === "running");
          if (live) await rpc.runCancel(live.runId);
        } catch {
          /* 取不到运行记录就按没有运行处理 */
        }
      }
      await rpc.remove(item.id);
      setDeleting(null);
      flashMsg(`已删除「${item.name}」`, "ok");
      await refreshItems();
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      log.error("删除自动化失败", {
        op: "remove",
        where: "pages/automation/Automation.tsx#removeItem",
        id: item.id,
        error: text,
      });
      setDeleting(null);
      flashMsg(`删除失败：${text}`);
      await refreshItems();
    }
  };

  /** 状态徽标：开启 = 执行中（任务在跑调度）；关闭 = 已停止。 */
  const statusText = (it: AutomationItem) => (it.enabled ? "执行中" : "已停止");

  return (
    <div className={styles.auPage}>
      {msg !== null && (
        <div className={msg.kind === "ok" ? styles.auMsgOk : styles.auMsgErr}>{msg.text}</div>
      )}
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

                {/* 执行中转圈（后端 status=running，5s 轮询感知） */}
                {it.status === "running" && (
                  <span className={styles.auSpin} title="执行中" />
                )}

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

                {/* 红色倒计时：距下次执行还有多久（enabled 且有 nextRunAt 才显示） */}
                {(() => {
                  const next = it.enabled ? describeNextRun(it.nextRunAt) : null;
                  return next === null ? null : (
                    <span className={styles.auNextRun}>{next}</span>
                  );
                })()}

                <span className={styles.auHover}>
                  {/* 运行/停止（开关语义）：开启=执行中→「停止」（停用）；关闭=已停止→「运行」（启用）。
                      频率为空（创建后等模型生成）时不可启用，提示先等模型回填。 */}
                  <button
                    type="button"
                    className={styles.auHoverBtn}
                    disabled={!it.enabled && it.frequency === null}
                    title={
                      !it.enabled && it.frequency === null
                        ? "执行频率未设置，生成中…生成后自动开启"
                        : undefined
                    }
                    onClick={(e) => {
                      e.stopPropagation();
                      if (it.enabled) stopAutomation(it);
                      else startAutomation(it);
                    }}
                  >
                    {it.enabled ? <StopIcon /> : <PlayIcon />}
                    {it.enabled ? "停止" : "运行"}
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
                      // 执行中（开启）→ 提示「请先停止再删除」（不弹删除确认）；已停止 → 弹确认删除
                      if (it.enabled) {
                        setRunningBlock(it);
                      } else {
                        setDeleting(it);
                      }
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

      {runningBlock !== null && (
        <ConfirmDialog
          title="无法删除"
          description={`「${runningBlock.name}」任务执行中（已开启），请先停止后再删除。`}
          confirmText="知道了"
          onConfirm={() => setRunningBlock(null)}
          onCancel={() => setRunningBlock(null)}
        />
      )}

      {deleting !== null && (
        <ConfirmDialog
          title="删除自动化"
          description={`确定删除「${deleting.name}」吗？删除后该条不再运行，此操作不可撤销。`}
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
