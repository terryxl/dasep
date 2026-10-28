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
import { errorFields } from '@dasep-ai/component/src/chat-view/services/log.ts'
import { getDefaultLogger } from "@dasep-ai/common"
import type { ModelCapability } from '../components/setting/modelCatalog'
import type { ModelSource } from '@dasep-ai/component/src/chat-view/services/types.ts'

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
}
