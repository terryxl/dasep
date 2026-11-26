/**
 * 模型设置页「个人自定义模型」三个下拉的当前选择（用户默认的「三模型」）。
 *
 * 落盘位置：桌面端自身偏好配置（dasep-config 桥 → 独立 yml
 * `~/.dasep/dasep-desktop/config.yml` 的 `defaultModels`，见 host/dasep-config.ts）。
 * 与「默认工作空间」(workspaceStore.ts) 同桥、同文件，只是不同顶层键。
 *
 * 为何独立存、不绕道 DSH：见 workspaceStore.ts 头部说明（DSH 把用户段回写进
 * cordis.patch.yml，每次 dev-all 重启被整体重写 → 设置重启即丢）。
 *
 * 存储结构（每个选择带足元数据，供启动时云端对齐使用）：
 *   defaultModels: {
 *     llm:      { id, source: 'cloud'|'local', cap: 'llm' },
 *     embedding:{ id, source, cap: 'embedding' },
 *     rerank:   { id, source, cap: 'rerank' },
 *   }
 *   key 不存在 = 跟随企业默认（orgModels）。
 *
 * 启动对齐语义见 ModelSettings 的 reconcilePicks：云端(cloud)模型以企业默认为准、
 * 本机自配(local)永远保留。
 *
 * 日志：所有 catch 分支落 app.log（scope `dasep-ui.model-picks`，带 op / where / stack）。
 */

import { createRpcClient } from "@dasep-ai/component"
import { setModelSelection, type StoredModelSelection } from "@dasep-ai/component/src/chat-view/store/modelStore.ts"
import { errorFields } from '@dasep-ai/component/src/chat-view/services/log.ts'
import { invalidateDescribeCache } from '@dasep-ai/component/src/chat-view/services/describeSettingsCache.ts'
import { asRecord, pathOps } from '@dasep-ai/component/src/chat-view/services/modelProfile.ts'
import { SETTINGS_NS, type ModelSource } from '@dasep-ai/component/src/chat-view/services/types.ts'
import { getDefaultLogger } from "@dasep-ai/common"
import type { ModelCapability } from '../components/setting/modelCatalog'

const client = createRpcClient()
const log = getDefaultLogger('dasep-ui.model-picks')
const WHERE = 'store/modelPicksStore.ts'

/** localStorage 镜像键（只读兜底 / 写前同步）。 */
const MIRROR_KEY = 'dasep.defaultModels'

/** 单个模型选择（带来源与类别元数据）。 */
export interface ModelPick {
  /** 模型 id（与 pools 中 SettingModel.id 对齐）。 */
  readonly id: string
  /** 来源：cloud=企业/云端托管，local=用户本机自配。 */
  readonly source: ModelSource
  /** 能力类别。 */
  readonly cap: ModelCapability
}

/** 三个下拉的当前选择；缺某 key = 跟随企业默认。 */
export type ModelPicks = Partial<Record<ModelCapability, ModelPick>>

const CAPS: readonly ModelCapability[] = ['llm', 'embedding', 'rerank']

function readMirror(): ModelPicks {
  try {
    const raw = globalThis.localStorage?.getItem(MIRROR_KEY)
    const value = raw ? (JSON.parse(raw) as ModelPicks | null) : null
    return value && typeof value === 'object' ? sanitize(value) : {}
  } catch (err) {
    log.debug('读取 localStorage 镜像失败，回退空选择', {
      op: 'read',
      where: `${WHERE}#readMirror`,
      fields: errorFields(err),
    })
    return {}
  }
}

function writeMirror(value: ModelPicks): void {
  try {
    globalThis.localStorage?.setItem(MIRROR_KEY, JSON.stringify(value))
  } catch (err) {
    // 隐私模式 / 配额限制：静默降级（写失败=选择没本地暂存，留痕）
    log.warn('写入 localStorage 镜像失败（模型选择未本地暂存）', {
      op: 'write',
      where: `${WHERE}#writeMirror`,
      fields: errorFields(err),
    })
  }
}

/** 去掉非对象 / 缺 id 的脏项，保证解析出的结构可用。 */
function sanitize(value: ModelPicks): ModelPicks {
  const out: ModelPicks = {}
  for (const cap of CAPS) {
    const p = value[cap]
    if (p && typeof p === 'object' && typeof p.id === 'string' && p.id) {
      out[cap] = {
        id: p.id,
        source: p.source === 'local' ? 'local' : 'cloud',
        cap,
      }
    }
  }
  return out
}

/** 从配置对象里取 `defaultModels`。 */
function fromDocument(value: unknown): ModelPicks {
  if (typeof value !== 'object' || value === null) return {}
  return sanitize(value as ModelPicks)
}

/** 去掉值为空 / 缺 id 的键（Partial 的「跟随企业」表达），便于干净落盘。 */
function toDocument(value: ModelPicks): ModelPicks {
  const out: ModelPicks = {}
  for (const cap of CAPS) {
    const p = value[cap]
    if (p && typeof p.id === 'string' && p.id) out[cap] = p
  }
  return out
}

/**
 * 把「主模型」下拉的选择 id 还原成 DSH 的 provider/model 选择。
 *
 * id 有两种形态（见 configuredModels.model.ts）：
 * - LLM：`<route>:<modelId>`（`llmModelId`）—— route 就是 DSH 的 provider，直接可用；
 * - `dasep:<cap>:<provider>:<model>`（`dasepModelId`）—— 是 dasep-models 条目的稳定 id，
 *   其中的 provider 是条目归属名（可能是 `custom`），**不保证等于 DSH 的 provider 路由**，
 *   解析不出可靠结果时返回 null（宁可不干预，也不要下发一个 DSH 不认的 provider）。
 */
export function selectionFromPickId(id: string): StoredModelSelection | null {
  if (id === "" || id.startsWith("dasep:")) return null;
  const at = id.indexOf(":");
  if (at <= 0 || at === id.length - 1) return null;
  return { provider: id.slice(0, at), model: id.slice(at + 1) };
}

/**
 * 把设置页选定的主模型同步到 DSH 的 `agent-default-model` 命名空间。
 *
 * 为什么必须有这一步：设置页下拉读的是桌面 config.yml 的 `defaultModels.llm`，
 * 而 DSH agent（含数字员工会话）运行时读的是 `settings/describe` 的
 * `agent-default-model`。只写前者会出现「界面显示 GLM、实际跑 doubao」的脱节。
 *
 * 空选择 = 跟随企业默认：把用户层 provider/model 回填成 namespace base，
 * 让 DSH 恢复企业下发的默认，而不是继续用上一次的个人选择。
 */
export async function syncDefaultModelSelection(id: string | undefined): Promise<void> {
  try {
    const describe = await client.describeSettings();
    const ns = describe.namespaces.find((n) => n.ns === SETTINGS_NS.defaultModel);
    if (ns === undefined) {
      log.warn('DSH 默认模型命名空间不可用，跳过同步', {
        op: 'sync',
        where: `${WHERE}#syncDefaultModelSelection`,
      });
      return;
    }
    const user = asRecord(ns.user);
    const selection = id === undefined ? null : selectionFromPickId(id);
    const base = asRecord(ns.base);
    const baseProvider = typeof base.provider === 'string' ? base.provider : '';
    const baseModel = typeof base.model === 'string' ? base.model : '';
    const next = selection ?? (baseProvider !== '' && baseModel !== ''
      ? { provider: baseProvider, model: baseModel }
      : null);
    if (next === null) {
      log.warn('主模型 id 无法还原成 DSH provider/model，保留 DSH 当前默认', {
        op: 'sync',
        where: `${WHERE}#syncDefaultModelSelection`,
        fields: { id: id ?? null },
      });
      return;
    }
    const target: Record<string, unknown> = { ...user, provider: next.provider, model: next.model };
    const ops = pathOps([], user, target);
    if (ops.length === 0) return;
    await client.mutateSettings(SETTINGS_NS.defaultModel, ops, ns.revision);
    invalidateDescribeCache();
    log.debug('主模型已同步到 DSH', {
      op: 'sync',
      where: `${WHERE}#syncDefaultModelSelection`,
      fields: { provider: next.provider, model: next.model },
    });
  } catch (err) {
    log.warn('同步主模型到 DSH 失败（桌面配置仍已保存）', {
      op: 'sync',
      where: `${WHERE}#syncDefaultModelSelection`,
      fields: errorFields(err),
    });
  }
}

/**
 * 新建任务时把「当前模型」复位到 **设置·模型与智能·个人自定义模型 → 主模型**。
 *
 * 为什么需要：`selectModel` 除了把模型装到会话上，还会**把这次选择持久化为 DSH 的全局
 * 默认**（vendor api/session-controller/src/commands.ts），UI 侧的 `modelStore` 指针也一直
 * 记着上一次用的模型。于是「新建任务」的空输入框会端着上一个会话的模型 —— 而用户期望的是
 * 设置里选定的主模型。
 *
 * 只在 `session/selectModel` **之前**（即会话还没建、第一条消息还没发）改指针是安全的：
 * `useChatSession#submit` 建好会话后会先按这份指针 `syncModelToSession` 再 `prompt`，
 * 所以新会话实际用的也就是主模型，不只是界面显示。
 *
 * 主模型选的是「跟随公司模型」（没有 llm 记录）时不干预 —— 那本来就该由 DSH 的全局默认决定。
 */
export async function applyDefaultLlmPick(): Promise<void> {
  try {
    const picks = await getDefaultModels();
    const pick = picks.llm;
    if (pick === undefined || pick.id === "") return;
    const selection = selectionFromPickId(pick.id);
    if (selection === null) {
      log.warn("主模型 id 无法还原成 provider/model，保留当前选择", {
        op: "config",
        where: `${WHERE}#applyDefaultLlmPick`,
        fields: { id: pick.id },
      });
      return;
    }
    setModelSelection(selection);
  } catch (err) {
    log.warn("复位主模型失败（保留当前选择）", {
      op: "config",
      where: `${WHERE}#applyDefaultLlmPick`,
      fields: errorFields(err),
    });
  }
}

/**
 * 读取三个模型下拉的当前选择。
 * 真源 = config 桥（`~/.dasep/dasep-desktop/config.yml` 的 `defaultModels`）；
 * 桥读不到时回落 localStorage 镜像。
 */
export async function getDefaultModels(): Promise<ModelPicks> {
  try {
    const config = await client.getDesktopConfig()
    return fromDocument((config as Record<string, unknown>).defaultModels)
  } catch (err) {
    log.warn('读取模型选择失败，回退本地镜像', {
      op: 'read',
      where: `${WHERE}#getDefaultModels`,
      fields: errorFields(err),
    })
    return readMirror()
  }
}

/**
 * 保存三个模型下拉的当前选择（即时写入：每次 onChange 都调）。
 * 先落 localStorage 镜像（本地立即可用），再异步写 config 桥（重启不丢）；
 * 桥不可用时静默降级为仅镜像。
 */
export async function setDefaultModels(value: ModelPicks): Promise<void> {
  const clean = toDocument(value)
  log.debug('保存模型选择（默认三模型）', {
    op: 'config',
    where: `${WHERE}#setDefaultModels`,
    fields: { caps: Object.keys(clean).join(',') },
  })
  writeMirror(clean)
  try {
    await client.setDesktopConfig({ defaultModels: clean })
  } catch (err) {
    // 宿主桥未加载等：先只落镜像，等下次写入自动带全量字段再同步
    log.warn('保存模型选择到 config 桥失败（仅落本地镜像）', {
      op: 'config',
      where: `${WHERE}#setDefaultModels`,
      fields: errorFields(err),
    })
  }
  // DSH 默认模型与桌面下拉是两份存储：不同步就会出现界面显示 A、agent 实际跑 B。
  await syncDefaultModelSelection(clean.llm?.id)
}
