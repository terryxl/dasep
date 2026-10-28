import { useState } from "react";
import {
  type ModelCapability,
  type SettingModel,
  type SettingProvider,
} from "./modelCatalog";
import { settingsStyles as styles } from "@dasep-ai/component";
import { errorFields } from "@dasep-ai/component/src/chat-view/services/log.ts"
import { getDefaultLogger } from "@dasep-ai/common"
import { friendlyModelError } from "@dasep-ai/component/src/chat-view/services/modelProfile.ts";
import { ConfirmDialog } from "@dasep-ai/component"

/**
 * 已配置的模型：按当前选中的能力 tab（主模型 / Embedding / Rerank）
 * 列出该能力下配置的模型，每个一行，提供 测试 / 编辑 / 删除。
 *
 * 「测试」走 DSH 原生的模型发现能力（`llm/discoverModels`，宿主侧发请求），
 * 不是前端假动画 —— 详见 hooks/useConfiguredModels.ts 的 `testModel`。
 *
 * 「编辑 / 删除」的可用性来自 `model.removable`，语义照搬 DSH 原生页：**只有用户层写下、
 * 基座层没有的条目才归本页管**（vendor client/ui-settings-models/src/client/store.ts）。
 * 由基座或企业下发带进来的条目删不掉，按钮保留但禁用并把原因写在 tooltip 里 ——
 * 直接隐藏比「点了没反应」更让人困惑。
 */

/** 一行的测试状态。 */
type RowTest = { state: "testing" | "ok" | "error"; note?: string };

export default function ModelList({
  groups,
  cap,
  onEdit,
  onDelete,
  onTest,
}: {
  groups: SettingProvider[];
  /** 当前激活的能力分类，仅展示该分类下的模型。 */
  cap: ModelCapability;
  onEdit: (provider: SettingProvider, model: SettingModel) => void;
  onDelete: (modelId: string) => void;
  /** 测试连接；返回宿主侧模型发现的结果。 */
  onTest: (provider: SettingProvider, model: SettingModel) => Promise<{ ok: boolean; note?: string }>;
}) {
  const [test, setTest] = useState<Record<string, RowTest>>({});
  // 待确认删除的模型 id：非空时弹出通用确认框。
  const [confirmId, setConfirmId] = useState<string | null>(null);

  const log = getDefaultLogger("dasep-ui.model-list");

  const runTest = async (g: SettingProvider, m: SettingModel) => {
    setTest((s) => ({ ...s, [m.id]: { state: "testing" } }));
    try {
      const outcome = await onTest(g, m);
      setTest((s) => ({
        ...s,
        [m.id]: outcome.ok
          ? { state: "ok", note: outcome.note }
          : { state: "error", note: friendlyModelError(outcome.note) },
      }));
    } catch (reason) {
      log.error("测试模型连接失败", { op: "test", where: "components/setting/ModelList.tsx#runTest", fields: errorFields(reason) });
      setTest((s) => ({
        ...s,
        [m.id]: { state: "error", note: friendlyModelError(reason) },
      }));
    }
  };

  const rows = groups.flatMap((g) =>
    g.models
      .filter((m) => (m.cap ?? "llm") === cap)
      .map((m) => ({ g, m })),
  );

  /** 不可管理的条目给一个说得出口的理由（tooltip）。 */
  const lockReason = (g: SettingProvider, m: SettingModel): string =>
    m.source === "cloud" || g.source === "cloud"
      ? "企业统管的模型：删了下次下发还会回来，且不该由成员改"
      : "该条目不是本页写入的（来自基座配置或 DSH 自带目录），本页不能改删";

  return (
    <>
      {rows.length === 0 && <div className={styles.empty}>该能力下暂未配置模型</div>}
      {rows.map(({ g, m }) => {
        const t = test[m.id];
        const managed = m.removable === true;
        return (
          <div className={styles.modelRowStatic} key={m.id}>
            <div className={styles.modelInfo}>
              <div className={styles.modelName}>
                {m.name}
                {m.kind === "local" && m.status === "off" && <span className={styles.offTag}>未启动</span>}
                {m.keyMissing === true && <span className={styles.offTag}>缺 Key</span>}
              </div>
              <div className={styles.modelNote}>{m.note}</div>
            </div>
            <div className={styles.modelVal}>
              {t?.state === "ok" && <span className={styles.connTag}>{t.note ?? "可用"}</span>}
              {t?.state === "error" && <span className={styles.errTag}>{t.note ?? "不可用"}</span>}
              <button
                type="button"
                className={styles.actBtn}
                disabled={t?.state === "testing"}
                onClick={() => void runTest(g, m)}
              >
                {t?.state === "testing" ? "测试中…" : "测试"}
              </button>
              <button
                type="button"
                className={styles.actBtn}
                disabled={!managed}
                title={managed ? undefined : lockReason(g, m)}
                onClick={() => onEdit(g, m)}
              >
                编辑
              </button>
              <button
                type="button"
                className={`${styles.actBtn} ${styles.actDanger}`}
                disabled={!managed}
                title={managed ? undefined : lockReason(g, m)}
                onClick={() => setConfirmId(m.id)}
              >
                删除
              </button>
            </div>
          </div>
        );
      })}

      {confirmId !== null && (() => {
        const target = rows.find((r) => r.m.id === confirmId);
        const name = target?.m.name ?? confirmId;
        return (
          <ConfirmDialog
            title="删除模型"
            description={
              <>
                确定要删除模型「<strong>{name}</strong>」吗？删除后不可恢复。
              </>
            }
            confirmText="删除"
            danger
            onConfirm={() => {
              onDelete(confirmId);
              setConfirmId(null);
            }}
            onCancel={() => setConfirmId(null)}
          />
        );
      })()}
    </>
  );
}
