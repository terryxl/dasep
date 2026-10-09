import { useEffect, useRef, useState } from "react";
import SettingsHeader from "../../components/setting/SettingsHeader";
import DefaultModels from "../../components/setting/DefaultModels";
import ModelList from "../../components/setting/ModelList";
import AddModelDialog, { type CustomModelDraft } from "../../components/setting/AddModelDialog";
import { ICONS } from "../../components/icons";
import {
  CAPABILITY_META,
  modelProviders,
  orgDefaults,
  type ModelCapability,
  type SettingModel,
  type SettingProvider,
} from "../../components/setting/modelCatalog";
import styles from "../../styles/model-settings.module.scss";

/**
 * 设置 · 模型与智能
 *
 * 顶栏居中「企业模型 / 个人自定义模型」两个 tab：
 * - 企业模型：默认模型 —— 企业统一设置、成员只读，按 LLM / Embedding / Rerank 展示；
 * - 个人自定义模型：为三类能力分别选择模型 + 独立「已配置的模型」卡片（测试 / 编辑 / 删除）。
 */

type Tab = "org" | "mine";

/** 克隆一份可变目录：新添加的模型在页面内存中追加（不落库）。 */
const cloneProviders = (): SettingProvider[] =>
  modelProviders.map((p) => ({ ...p, models: p.models.map((m) => ({ ...m })) }));

export default function ModelSettings() {
  const [tab, setTab] = useState<Tab>("org");
  const [providers, setProviders] = useState<SettingProvider[]>(cloneProviders);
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

  const allModels = providers.flatMap((p) => p.models);
  const poolFor = (cap: ModelCapability) => allModels.filter((m) => (m.cap ?? "llm") === cap);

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
      endpoint: provider.endpoint ?? model.note,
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

  // 自定义模型 → 追加到内存目录；编辑则按 id 原地更新。
  const saveModel = (draft: CustomModelDraft) => {
    setProviders((prev) => {
      if (editId) {
        return prev.map((p) => ({
          ...p,
          models: p.models.map((m) =>
            m.id === editId
              ? { ...m, name: draft.modelName, note: draft.endpoint, kind: draft.kind, cap: draft.cap }
              : m,
          ),
        }));
      }
      const modelId = `${draft.providerId}:${draft.modelName}`;
      const model: SettingModel = {
        id: modelId,
        name: draft.modelName,
        note: draft.endpoint,
        kind: draft.kind,
        cap: draft.cap,
        ...(draft.kind === "local" ? { status: "ready" as const } : {}),
      };
      const idx = prev.findIndex((p) => p.id === draft.providerId);
      if (idx >= 0) {
        return prev.map((p, i) => (i === idx ? { ...p, models: [...p.models, model] } : p));
      }
      const group: SettingProvider = {
        id: draft.providerId,
        name: draft.providerName,
        initial: draft.initial,
        color: draft.color,
        kind: draft.kind,
        endpoint: draft.endpoint,
        models: [model],
      };
      return [...prev, group];
    });
  };

  const deleteModel = (modelId: string) => {
    setProviders((prev) =>
      prev.map((p) => ({ ...p, models: p.models.filter((m) => m.id !== modelId) })),
    );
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
            <button type="button" className={styles.addModel} onClick={openAdd}>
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
      </div>

      {addOpen && <AddModelDialog onClose={closeDialog} onSubmit={saveModel} initial={initial} />}
    </>
  );
}
