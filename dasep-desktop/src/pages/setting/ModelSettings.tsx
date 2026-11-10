import { useEffect, useRef, useState } from "react";
import { errorFields } from "@dasep-ai/component/src/chat-view/services/log.ts"
import { getDefaultLogger } from "@dasep-ai/common"
import SettingsHeader from "../../components/setting/SettingsHeader";
import DefaultModels from "../../components/setting/DefaultModels";
import ModelList from "../../components/setting/ModelList";
import AddModelDialog, { type CustomModelDraft } from "../../components/setting/AddModelDialog";
import { ICONS, settingsStyles as styles } from "@dasep-ai/component";
import {
  CAPABILITY_META,
  type ModelCapability,
  type OrgModels,
  type SettingModel,
  type SettingProvider,
} from "../../components/setting/modelCatalog";
import { useConfiguredModels } from "../../hooks/useConfiguredModels";
import { getDefaultModels, setDefaultModels, type ModelPicks } from "../../store/modelPicksStore";
import { friendlyModelError } from "@dasep-ai/component/src/chat-view/services/modelProfile.ts";

export const name = "setting-model";
/**
 * 设置 · 模型与智能
 *
 * 顶栏居中「企业模型 / 个人自定义模型」两个 tab：
 * - 企业模型：默认模型 —— 企业统一设置、成员只读，按 LLM / Embedding / Rerank 展示；
 * - 个人自定义模型：为三类能力分别选择模型 + 独立「已配置的模型」卡片（测试 / 编辑 / 删除）。
 *
 * 「个人自定义模型」的数据**全部来自 DSH 真实存储**（见 hooks/useConfiguredModels.ts）：
 * - 下拉框的可选池 `pools`      ← 与列表同口径，**只含配置里真实存在的模型**（云端 + 本机自配）；
 * - 「已配置的模型」列表 `providers` ← `llm-pi-ai.providers` + `dasep-models.models`。
 * DSH 内置适配器写在代码里的模型（DEFAULT_MODELS / `session/modelCatalog`）用户删改不了，
 * 既不进列表、也不进下拉框 —— 没配模型时下拉就是空的，如实显示提示而不是拿内置模型充数。
 * 新增 / 编辑 / 删除会写回同一份 settings（落盘即时生效，无需重启 DSH）。
 *
 * 「三个默认模型下拉」的当前选择（用户开会话时实际默认使用的模型）落在桌面端偏好
 * config.yml（`~/.dasep/dasep-desktop/config.yml` 的 `defaultModels`，见 store/modelPicksStore.ts），
 * 与「默认工作空间」同桥、重启不丢。每个选择带 `source`(cloud/local) 与 `cap` 元数据，
 * 供打开设置页时与云端对齐（cloud 以企业默认覆盖、local 保留）。全量模型本体仍在 DSH，
 * 这里只存轻量选择，不重复存云端模型。
 */

type Tab = "org" | "mine";

const log = getDefaultLogger("dasep-ui.model-settings");

/**
 * 与云端对齐一次（打开设置页、拿到 `orgModels` / `pools` 之后）：
 * - 用户选的是**本机自配**(local) → 永远保留，不被云端覆盖；但该模型已从配置里删掉就清掉；
 * - 用户选的是**云端**(cloud) → 以**当前**企业默认覆盖（企业可能换了模型，也可能不再下发）；
 *   企业未下发 / 标识不明 → 不留过期的云端选择（缺 key 即「跟随企业默认」）。
 * 仅当结果与存储不一致时 `dirty=true`（只有此时才写回 config.yml）。
 */
function reconcilePicks(
  stored: ModelPicks,
  org: OrgModels,
  pools: Record<ModelCapability, SettingModel[]>,
): { picks: ModelPicks; dirty: boolean } {
  const out: ModelPicks = {};
  let dirty = false;
  const inPool = (cap: ModelCapability, id: string) =>
    id !== "" && pools[cap]?.some((m) => m.id === id) === true;
  for (const cap of ["llm", "embedding", "rerank"] as ModelCapability[]) {
    const s = stored[cap];
    if (s === undefined) continue;
    if (s.source === "local") {
      if (inPool(cap, s.id)) out[cap] = s;
      else dirty = true;
      continue;
    }
    // 云端选择：必须对到「当前企业默认」，否则宁可清掉也不留一个指不到模型的 id。
    const orgM = org[cap];
    if (orgM !== null && inPool(cap, orgM.id)) {
      out[cap] = { id: orgM.id, source: "cloud", cap };
      if (orgM.id !== s.id) dirty = true;
    } else {
      dirty = true;
    }
  }
  return { picks: out, dirty };
}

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
    saveRoute: persistRoute,
    deleteModel: removeModel,
    testModel,
  } = useConfiguredModels();
  /** 三个默认模型下拉的当前选择；缺某 key = 跟随企业默认。 */
  const [picks, setPicks] = useState<ModelPicks>({});
  /**
   * 打开设置页（从 DSH 拉到 orgModels / pools 后）与云端对齐一次：
   * cloud 选择以企业默认覆盖、local 选择保留。详见 reconcilePicks。
   */
  const initialized = useRef(false);
  useEffect(() => {
    if (status !== "ready" || initialized.current) return;
    initialized.current = true;
    void (async () => {
      const stored = await getDefaultModels();
      const { picks: reconciled, dirty } = reconcilePicks(stored, orgModels, pools);
      setPicks(reconciled);
      if (dirty) await setDefaultModels(reconciled);
    })();
  }, [status, orgModels, pools]);
  const [addOpen, setAddOpen] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  const [initial, setInitial] = useState<CustomModelDraft | undefined>(undefined);
  /** 编辑的是整条路由的模型清单：这些模型在弹窗里全部预勾上。 */
  const [editModels, setEditModels] = useState<string[] | undefined>(undefined);
  const [capTab, setCapTab] = useState<ModelCapability>("llm");
  /** 正在编辑的模型所属路由是否已配好 Key（决定弹窗里 Key 框的占位文案）。 */
  const [keyConfigured, setKeyConfigured] = useState(false);

  // 某能力下可选的模型池：只含配置里真实存在的模型（企业下发 + 用户自配）。
  const poolFor = (cap: ModelCapability) => pools[cap];

  const openAdd = () => {
    setEditId(null);
    setEditModels(undefined);
    setInitial(undefined);
    setAddOpen(true);
  };

  /**
   * 编辑一条服务商（列表里合并后的那一条）：把它的**全部模型**带进弹窗并预勾上。
   * 弹窗里取消勾选 = 从这条路由的清单里移除，保存即 replace。
   */
  const openEdit = (provider: SettingProvider) => {
    const models = provider.models.filter((m) => (m.cap ?? "llm") === capTab);
    const head = models[0];
    if (head === undefined) return;
    setEditId(`${provider.id}:${head.id}`);
    setEditModels(models.map((m) => m.name));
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
      modelName: head.name,
      cap: head.cap ?? "llm",
    });
    setAddOpen(true);
  };

  const closeDialog = () => {
    setAddOpen(false);
    setEditId(null);
    setEditModels(undefined);
    setInitial(undefined);
    setKeyConfigured(false);
  };

  /** 三个默认模型下拉变更：即时写 config.yml（含 source/cap 元数据，供云端对齐）。 */
  const onPickChange = (cap: ModelCapability, value: string) => {
    const next: ModelPicks =
      value === ""
        ? (() => {
            const n = { ...picks };
            delete n[cap];
            return n;
          })()
        : {
            ...picks,
            [cap]: {
              id: value,
              source: pools[cap]?.find((m) => m.id === value)?.source ?? "cloud",
              cap,
            },
          };
    setPicks(next);
    void setDefaultModels(next);
  };

  // 添加：同一服务商多选 → 逐条新增（saveModel）；编辑：这条路由的清单整体替换（saveRoute）。
  const saveModel = async (drafts: CustomModelDraft[]) => {
    if (drafts.length === 0) return;
    try {
      if (editModels !== undefined) await persistRoute(drafts);
      else await persistModel(drafts, editId);
      closeDialog();
    } catch (err) {
      // 失败原因由 hook 的 error 暴露；对话框保持打开，便于用户修正后重试。
      log.error("保存模型失败", { op: "update", where: "pages/setting/ModelSettings.tsx#saveModel", fields: errorFields(err) });
      throw err;
    }
  };

  /** 删除一条服务商：把它名下的模型逐个删掉（后端会各自重载一次列表）。 */
  const deleteGroup = (_provider: SettingProvider, models: SettingModel[]) => {
    void (async () => {
      for (const m of models) await removeModel(m.id);
    })();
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
      // 编辑态回填的是掩码占位（已存 Key 不可回显）：当作「没填」——宿主会按引用名自己取。
      apiKey: draft.apiKey === "••••••••" ? undefined : draft.apiKey,
    });
    return outcome.kind === "found"
      ? {
          ok: true,
          count: outcome.models.length,
          // 把端点自报的清单**完整**交给弹窗（含 contextWindow / maxTokens / inputModalities）：
          // 它会并入模型下拉框、在用户没填模型名时默认取第一个，并在保存时把能力落进档案。
          // ⚠️ 别再 `.map((m) => m.id)` —— 那样能力字段就丢了，「添加时保存」无从谈起。
          models: outcome.models,
        }
      : { ok: false, message: outcome.message };
  };

  const tabs = (
    <div className={styles.tabs}>
      <button
        type="button"
        className={tab === "org" ? `${styles.tab} ${styles.tabOn}` : styles.tab}
        onClick={() => setTab("org")}
      >
        <span className={styles.dot} style={{ background: "#4d6bfe" }} />
        企业模型
      </button>
      <button
        type="button"
        className={tab === "mine" ? `${styles.tab} ${styles.tabOn}` : styles.tab}
        onClick={() => setTab("mine")}
      >
        <span className={styles.dot} style={{ background: "#a78bfa" }} />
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
        // 「添加自定义模型」只在「个人自定义模型」tab 显示；企业模型 tab 隐藏。
        action={
          tab === "mine" ? (
            <button type="button" className={styles.addModel} onClick={openAdd} disabled={busy}>
              {ICONS["plus"]}
              <span>添加自定义模型</span>
            </button>
          ) : undefined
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
                <div className={styles.empty}>读取企业模型失败：{friendlyModelError(error)}</div>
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
                  读取 DSH 模型存储失败：{friendlyModelError(error)}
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
                          value={picks[c.id]?.id ?? ""}
                          onChange={(e) => onPickChange(c.id, e.target.value)}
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
                    {error !== null && <div className={styles.ds}>操作失败：{friendlyModelError(error)}</div>}
                  </div>
                  <div className={styles.tabs}>
                    {CAPABILITY_META.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        className={capTab === c.id ? `${styles.tab} ${styles.tabOn}` : styles.tab}
                        onClick={() => setCapTab(c.id)}
                      >
                        <span className={styles.dot} style={{ background: c.color }} />
                        {c.label}
                      </button>
                    ))}
                  </div>
                  <ModelList
                    groups={providers}
                    cap={capTab}
                    onEdit={openEdit}
                    onDelete={deleteGroup}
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
          initialModels={editModels}
          catalogRoutes={catalogRoutes}
          keyConfigured={keyConfigured}
        />
      )}
    </>
  );
}
