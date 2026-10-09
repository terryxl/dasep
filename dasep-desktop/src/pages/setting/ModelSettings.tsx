import { useEffect, useRef, useState } from "react";
import SettingsHeader from "../../components/setting/SettingsHeader";
import DefaultModels from "../../components/setting/DefaultModels";
import ModelList from "../../components/setting/ModelList";
import AddModelDialog, { type CustomModelDraft } from "../../components/setting/AddModelDialog";
import { ICONS } from "../../components/icons";
import {
  CAPABILITY_META,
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
 * - 下拉框的可选池 `pools`      ← 与列表同口径，**只含配置里真实存在的模型**；
 * - 「已配置的模型」列表 `providers` ← `llm-pi-ai.providers` + `dasep-models.models`。
 * DSH 内置适配器写在代码里的模型（DEFAULT_MODELS / `session/modelCatalog`）用户删改不了，
 * 既不进列表、也不进下拉框 —— 没配模型时下拉就是空的，如实显示提示而不是拿内置模型充数。
 * 新增 / 编辑 / 删除会写回同一份 settings（落盘即时生效，无需重启 DSH）。
 */

type Tab = "org" | "mine";

export default function ModelSettings() {
  const [tab, setTab] = useState<Tab>("org");
  const {
    providers,
    pools,
    orgModels,
    catalogRoutes,
    status,
    error,
    busy,
    reload,
    saveModel: persistModel,
    deleteModel: removeModel,
    testModel,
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
  /** 正在编辑的模型所属路由是否已配好 Key（决定弹窗里 Key 框的占位文案）。 */
  const [keyConfigured, setKeyConfigured] = useState(false);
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

  // 某能力下可选的模型池：只含配置里真实存在的模型（企业下发 + 用户自配）。
  const poolFor = (cap: ModelCapability) => pools[cap];

  const openAdd = () => {
    setEditId(null);
    setInitial(undefined);
    setAddOpen(true);
  };

  const openEdit = (provider: SettingProvider, model: SettingModel) => {
    setEditId(model.id);
    setKeyConfigured(provider.keyConfigured === true);
    setInitial({
      // LLM 用 route id（= providers 字典的键）；Embedding / Rerank 的分组 id 是
      // `dasep:<展示名>`，这里给展示名，由弹窗按名回填到内置清单的供应商。
      providerId: provider.id.startsWith("dasep:") ? provider.name : provider.id,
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
    setKeyConfigured(false);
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

  /**
   * 「测试」按钮 → DSH 原生的模型发现（`llm/discoverModels`）。
   * 目录路由只需 route（适配器自答）；手写网关用存储里的端点，Key 由宿主按引用解析。
   */
  const testRow = async (provider: SettingProvider, model: SettingModel) => {
    const cap = model.cap ?? "llm";
    const outcome = await testModel({
      cap,
      route: cap === "llm" ? provider.id : undefined,
      baseURL: provider.endpoint,
    });
    return outcome.kind === "found"
      ? {
          ok: true,
          note:
            outcome.models.length === 0
              ? "可用"
              : `可用 · ${String(outcome.models.length)} 个模型`,
        }
      : { ok: false, note: outcome.message };
  };

  /** 「测试连接」（弹窗内）→ 同上，但用表单当前的草稿（含未存的端点与 Key）。 */
  const testDraft = async (draft: CustomModelDraft) => {
    const outcome = await testModel({
      cap: draft.cap,
      route: draft.providerId,
      baseURL: draft.endpoint,
      apiKey: draft.apiKey,
    });
    return outcome.kind === "found"
      ? { ok: true, count: outcome.models.length }
      : { ok: false, message: outcome.message };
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
          <>
            {status === "loading" && (
              <section className={styles.card}>
                <div className={styles.empty}>正在读取 DSH 模型存储…</div>
              </section>
            )}
            {status === "error" && (
              <section className={styles.card}>
                <div className={styles.empty}>读取企业模型失败：{error}</div>
              </section>
            )}
            {status === "ready" && <DefaultModels org={orgModels} />}
          </>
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
                          <option value="">
                            {orgModels[c.id] === null
                              ? "跟随公司模型（企业未下发）"
                              : `跟随公司模型（${orgModels[c.id]!.name}）`}
                          </option>
                          {poolFor(c.id).length === 0 && (
                            // 纯提示，不可选中（value 与「跟随公司模型」同为空串，加 disabled 防误选）
                            <option value="" disabled>
                              该能力暂无模型，可点击右上角添加
                            </option>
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
                    onTest={testRow}
                  />
                </section>
              </>
            )}
          </>
        )}
      </div>

      {addOpen && (
        <AddModelDialog
          onClose={closeDialog}
          onSubmit={saveModel}
          onTest={testDraft}
          initial={initial}
          catalogRoutes={catalogRoutes}
          keyConfigured={keyConfigured}
        />
      )}
    </>
  );
}
