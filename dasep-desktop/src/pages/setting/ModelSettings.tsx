import { useEffect, useRef, useState } from "react";
import SettingsHeader from "../../components/setting/SettingsHeader";
import DefaultModels from "../../components/setting/DefaultModels";
import ModelList from "../../components/setting/ModelList";
import AddModelDialog, { type CustomModelDraft } from "../../components/setting/AddModelDialog";
import { ICONS } from "../../components/icons";
import {
  CAPABILITY_META,
  orgDefaults,
  type ModelCapability,
  type SettingModel,
  type SettingProvider,
} from "../../components/setting/modelCatalog";
import { useConfiguredModels } from "../../hooks/useConfiguredModels";
import styles from "../../styles/model-settings.module.scss";

/**
 * 设置 · 模型与智能
 *
 * 顶栏居中「企业模型 / 个人自定义模型」两个 tab：
 * - 企业模型：默认模型 —— 企业统一设置、成员只读，按 LLM / Embedding / Rerank 展示；
 * - 个人自定义模型：为三类能力分别选择模型 + 独立「已配置的模型」卡片（测试 / 编辑 / 删除）。
 *
 * 「个人自定义模型」的数据**全部来自 DSH 真实存储**（见 hooks/useConfiguredModels.ts）：
 * - 下拉框的可选池 `pools`      ← DSH 内置 catalog ∪ 已配置（「可选」要含内置模型）；
 * - 「已配置的模型」列表 `providers` ← **只含配置里真实存在的**（`llm-pi-ai.providers`
 *   + `dasep-models.models`）。DSH 内置适配器写在代码里的模型（DEFAULT_MODELS）
 *   用户删改不了，因此不在列表里 —— 它们只作为下拉选项出现。
 * 新增 / 编辑 / 删除会写回同一份 settings（落盘即时生效，无需重启 DSH）。
 */

type Tab = "org" | "mine";

export default function ModelSettings() {
  const [tab, setTab] = useState<Tab>("org");
  const {
    providers,
    pools,
    status,
    error,
    busy,
    reload,
    saveModel: persistModel,
    deleteModel: removeModel,
  } = useConfiguredModels();
  // 空字符串 = 跟随企业默认
  const [picks, setPicks] = useState<Record<ModelCapability, string>>({
    llm: "",
    embedding: "",
    rerank: "",
  });
  const [addOpen, setAddOpen] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  const [initial, setInitial] = useState<CustomModelDraft | undefined>(undefined);
  const [capTab, setCapTab] = useState<ModelCapability>("llm");
  const [saved, setSaved] = useState(false);
  const saveTimer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (saveTimer.current !== null) window.clearTimeout(saveTimer.current);
    },
    [],
  );

  const saveAll = () => {
    setSaved(true);
    if (saveTimer.current !== null) window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => setSaved(false), 1600);
  };

  // 某能力下可选的模型池（含 DSH 内置，供用户在「个人自定义模型」里选择）。
  const poolFor = (cap: ModelCapability) => pools[cap];

  const openAdd = () => {
    setEditId(null);
    setInitial(undefined);
    setAddOpen(true);
  };

  const openEdit = (provider: SettingProvider, model: SettingModel) => {
    setEditId(model.id);
    setInitial({
      providerId: provider.id,
      providerName: provider.name,
      initial: provider.initial,
      color: provider.color,
      kind: provider.kind,
      endpoint: provider.endpoint ?? "",
      modelName: model.name,
      cap: model.cap ?? "llm",
    });
    setAddOpen(true);
  };

  const closeDialog = () => {
    setAddOpen(false);
    setEditId(null);
    setInitial(undefined);
  };

  // 写回 DSH 存储（llm-pi-ai.providers / dasep-models）；成功后 hook 自动重载列表。
  const saveModel = async (draft: CustomModelDraft) => {
    try {
      await persistModel(draft, editId);
      closeDialog();
    } catch {
      // 失败原因由 hook 的 error 暴露；对话框保持打开，便于用户修正后重试。
    }
  };

  const deleteModel = (modelId: string) => {
    void removeModel(modelId);
  };

  const tabs = (
    <div className={styles.tabs}>
      <button
        type="button"
        className={tab === "org" ? `${styles.tab} ${styles.tabOn}` : styles.tab}
        onClick={() => setTab("org")}
      >
        企业模型
      </button>
      <button
        type="button"
        className={tab === "mine" ? `${styles.tab} ${styles.tabOn}` : styles.tab}
        onClick={() => setTab("mine")}
      >
        个人自定义模型
      </button>
    </div>
  );

  return (
    <>
      <SettingsHeader
        title="模型与智能"
        subtitle="默认模型与企业统一策略、个人模型配置"
        center={tabs}
        action={
          <>
            <button type="button" className={styles.addModel} onClick={openAdd} disabled={busy}>
              {ICONS["plus"]}
              <span>添加自定义模型</span>
            </button>
            <button type="button" className={styles.saveBtn} onClick={saveAll}>
              {saved ? (
                <>
                  {ICONS["check"]}
                  <span>已保存</span>
                </>
              ) : (
                <>
                  {ICONS["save"]}
                  <span>保存所有配置</span>
                </>
              )}
            </button>
          </>
        }
      />

      <div className={styles.body}>
        {tab === "org" ? (
          <DefaultModels />
        ) : (
          <>
            {status === "loading" && (
              <section className={styles.card}>
                <div className={styles.empty}>正在读取 DSH 模型存储…</div>
              </section>
            )}

            {status === "error" && (
              <section className={styles.card}>
                <div className={styles.empty}>
                  读取 DSH 模型存储失败：{error}
                  <button type="button" className={styles.actBtn} onClick={reload}>
                    重试
                  </button>
                </div>
              </section>
            )}

            {status === "ready" && (
              <>
                <section className={styles.card}>
                  {CAPABILITY_META.map((c) => (
                    <div className={styles.capRow} key={c.id}>
                      <div className={styles.capMain}>
                        <div className={styles.capLabel}>{c.label}</div>
                        <div className={styles.ds}>{c.desc}</div>
                      </div>
                      <div className={styles.capVal}>
                        <select
                          className={styles.select}
                          value={picks[c.id]}
                          onChange={(e) => setPicks((p) => ({ ...p, [c.id]: e.target.value }))}
                        >
                          <option value="">跟随公司模型（{orgDefaults[c.id].name}）</option>
                          {poolFor(c.id).length === 0 && (
                            <option value="">该能力暂无模型，可点击右上角添加</option>
                          )}
                          {poolFor(c.id).map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.name}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                  ))}
                </section>

                <section className={styles.card}>
                  <div className={styles.cardHead}>
                    <div className={styles.gt}>已配置的模型</div>
                    {error !== null && <div className={styles.ds}>操作失败：{error}</div>}
                  </div>
                  <div className={styles.tabs}>
                    {CAPABILITY_META.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        className={capTab === c.id ? `${styles.tab} ${styles.tabOn}` : styles.tab}
                        onClick={() => setCapTab(c.id)}
                      >
                        {c.label}
                      </button>
                    ))}
                  </div>
                  <ModelList
                    groups={providers}
                    cap={capTab}
                    onEdit={openEdit}
                    onDelete={deleteModel}
                  />
                </section>
              </>
            )}
          </>
        )}
      </div>

      {addOpen && <AddModelDialog onClose={closeDialog} onSubmit={saveModel} initial={initial} />}
    </>
  );
}
