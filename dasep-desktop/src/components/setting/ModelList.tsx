import { useState } from "react";
import {
  type ModelCapability,
  type SettingModel,
  type SettingProvider,
} from "./modelCatalog";
import { settingsStyles as styles, ConfirmDialog } from "@dasep-ai/component";
import { errorFields } from "@dasep-ai/component/src/chat-view/services/log.ts"
import { getDefaultLogger } from "@dasep-ai/common"
import { friendlyModelError } from "@dasep-ai/component/src/chat-view/services/modelProfile.ts";

/**
 * 已配置的模型：按当前选中的能力 tab（主模型 / Embedding / Rerank）列出该能力下的模型。
 *
 * **一个服务商（route）= 一条**：同一家网关下配了几个模型，只在列表里占一行，
 * 模型名并排写在这行里；`测试 / 编辑 / 删除` 也都是按这条路由整体操作 ——
 * 编辑打开的是「这条路由的模型清单」，弹窗里多选/取消勾选即增删模型。
 *
 * 「测试」走 DSH 原生的模型发现能力（`llm/discoverModels`，宿主侧发请求），
 * 不是前端假动画 —— 详见 hooks/useConfiguredModels.ts 的 `testModel`。
 *
 * 「编辑 / 删除」的可用性来自 `removable`，语义照搬 DSH 原生页：**只有用户层写下、
 * 基座层没有的条目才归本页管**（vendor client/ui-settings-models/src/client/store.ts）。
 * 由基座或企业下发带进来的条目删不掉，按钮保留但禁用并把原因写在 tooltip 里 ——
 * 直接隐藏比「点了没反应」更让人困惑。
 */

/** 一条路由的测试状态。 */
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
  /** 编辑一条路由：弹窗里回填它的全部模型（不是单个模型）。 */
  onEdit: (provider: SettingProvider) => void;
  /** 删除一条路由下的全部模型（弹窗里也能逐个取消勾选）。 */
  onDelete: (provider: SettingProvider, models: SettingModel[]) => void;
  /** 测试连接；返回宿主侧模型发现的结果。 */
  onTest: (provider: SettingProvider, model: SettingModel) => Promise<{ ok: boolean; note?: string }>;
}) {
  const [test, setTest] = useState<Record<string, RowTest>>({});
  // 待确认删除的路由 id：非空时弹出通用确认框。
  const [confirmId, setConfirmId] = useState<string | null>(null);

  const log = getDefaultLogger("dasep-ui.model-list");

  const runTest = async (g: SettingProvider, m: SettingModel) => {
    setTest((s) => ({ ...s, [g.id]: { state: "testing" } }));
    try {
      const outcome = await onTest(g, m);
      setTest((s) => ({
        ...s,
        [g.id]: outcome.ok
          ? { state: "ok", note: outcome.note }
          : { state: "error", note: friendlyModelError(outcome.note) },
      }));
    } catch (reason) {
      log.error("测试模型连接失败", { op: "test", where: "components/setting/ModelList.tsx#runTest", fields: errorFields(reason) });
      setTest((s) => ({
        ...s,
        [g.id]: { state: "error", note: friendlyModelError(reason) },
      }));
    }
  };

  // 同一服务商（route）的模型合成**一条**。
  const groupsShown = groups
    .map((g) => ({ g, models: g.models.filter((m) => (m.cap ?? "llm") === cap) }))
    .filter((entry) => entry.models.length > 0);

  /** 这条路由的名字：`自定义` 是服务商卡片名，不是身份 —— 退回 route id。 */
  const headName = (g: SettingProvider): string =>
    g.name.trim() === "" || g.name === "自定义" ? g.id : g.name;

  /** 不可管理的条目给一个说得出口的理由（tooltip）。 */
  const lockReason = (g: SettingProvider, models: readonly SettingModel[]): string =>
    models.some((m) => m.source === "cloud") || g.source === "cloud"
      ? "企业统管的模型：删了下次下发还会回来，且不该由成员改"
      : "该条目不是本页写入的（来自基座配置或 DSH 自带目录），本页不能改删";

  return (
    <>
      {groupsShown.length === 0 && <div className={styles.empty}>该能力下暂未配置模型</div>}
      {groupsShown.map(({ g, models }) => {
        const t = test[g.id];
        const managed = models.every((m) => m.removable === true);
        const first = models[0]!;
        const missingKey = models.some((m) => m.keyMissing === true);
        return (
          <div className={styles.modelRowStatic} key={g.id}>
            <div className={styles.modelInfo}>
              <div className={styles.modelName}>
                <span className={styles.mav} style={{ background: g.color }}>
                  {g.initial}
                </span>
                {headName(g)}
                <span className={styles.kindTag}>{g.kind === "cloud" ? "云端" : "本地"}</span>
                {missingKey && <span className={styles.offTag}>缺 Key</span>}
              </div>
              <div className={styles.modelNote}>
                {/* 这条路由下的全部模型名并排写出来 —— 合并成一条之后，这里就是它的「内容」 */}
                {models.map((m) => m.name).join(" · ")}
                {g.endpoint !== undefined && g.endpoint !== "" ? ` · ${g.endpoint}` : ""}
              </div>
            </div>
            <div className={styles.modelVal}>
              {t?.state === "ok" && <span className={styles.connTag}>{t.note ?? "可用"}</span>}
              {t?.state === "error" && <span className={styles.errTag}>{t.note ?? "不可用"}</span>}
              <button
                type="button"
                className={styles.actBtn}
                disabled={t?.state === "testing"}
                onClick={() => void runTest(g, first)}
              >
                {t?.state === "testing" ? "测试中…" : "测试"}
              </button>
              <button
                type="button"
                className={styles.actBtn}
                disabled={!managed}
                title={managed ? undefined : lockReason(g, models)}
                onClick={() => onEdit(g)}
              >
                编辑
              </button>
              <button
                type="button"
                className={`${styles.actBtn} ${styles.actDanger}`}
                disabled={!managed}
                title={managed ? undefined : lockReason(g, models)}
                onClick={() => setConfirmId(g.id)}
              >
                删除
              </button>
            </div>
          </div>
        );
      })}

      {confirmId !== null && (() => {
        const target = groupsShown.find((r) => r.g.id === confirmId);
        const names = target?.models.map((m) => m.name).join("、") ?? confirmId;
        return (
          <ConfirmDialog
            title="删除模型"
            description={
              <>
                确定要删除「<strong>{headName(target!.g)}</strong>」下的
                <strong>{names}</strong> 吗？删除后不可恢复。
              </>
            }
            confirmText="删除"
            danger
            onConfirm={() => {
              if (target !== undefined) onDelete(target.g, target.models);
              setConfirmId(null);
            }}
            onCancel={() => setConfirmId(null)}
          />
        );
      })()}
    </>
  );
}
