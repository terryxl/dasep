/**
 * 「当前模型」指针（localStorage 持久化）。
 *
 * DSH 侧确实有一份全局默认模型（`agentDefaultModel`，`session/modelCatalog` 的
 * `default` 字段就是它），但**只有带 sessionId 的 `session/selectModel` 能改它**
 * —— 那个端点会先恢复会话、再把选择写进会话、最后在后台持久化为新的全局默认。
 * 对话页目前还没有真实会话，所以这里先存一份本 UI 的选择指针：
 * 有会话时同步给 DSH，没有会话时至少界面能如实反映用户选了什么。
 *
 * 模型**列表**不在这里缓存 —— 它来自 DSH 真实注册表（`modelCatalog()`）。
 *
 * 日志：localStorage 读/写失败分别落 debug / warn（scope `dasep-ui.model`）。
 */

import { errorFields } from '../services/log.ts'
import { getDefaultLogger } from "@dasep-ai/common"

const log = getDefaultLogger('dasep-ui.model')
const WHERE = 'store/modelStore.ts'

const SELECTION_KEY = 'dasep.currentModel'

/** 一次模型选择：provider + model（可选推理强度）。与 DSH `ModelSelection` 同形。 */
export interface StoredModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

function read<T>(key: string, fallback: T): T {
  try {
    const raw = globalThis.localStorage?.getItem(key)
    return raw ? (JSON.parse(raw) as T) : fallback
  } catch (err) {
    log.debug('读取 localStorage 失败，回退默认值', {
      op: 'read',
      where: `${WHERE}#read`,
      fields: errorFields(err, { key }),
    })
    return fallback
  }
}

function write(key: string, value: unknown): void {
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify(value))
  } catch (err) {
    // 隐私模式 / 配额限制：静默降级（选择本次生效但不持久化）
    log.warn('写入 localStorage 失败（当前模型选择未持久化）', {
      op: 'write',
      where: `${WHERE}#write`,
      fields: errorFields(err, { key }),
    })
  }
}

/** 读取「当前模型」；无或格式不合法返回 null。 */
export function getModelSelection(): StoredModelSelection | null {
  const value = read<StoredModelSelection | null>(SELECTION_KEY, null)
  if (!value || typeof value.provider !== 'string' || typeof value.model !== 'string') return null
  return value
}

/** 设置「当前模型」；传 `null` 表示清空（例如会话里存的模型已不可用、等用户重选）。 */
export function setModelSelection(value: StoredModelSelection | null): void {
  log.debug(value === null ? '清空当前模型' : '切换当前模型', {
    op: 'config',
    where: `${WHERE}#setModelSelection`,
    fields: value === null ? {} : { provider: value.provider, model: value.model },
  })
  write(SELECTION_KEY, value)
  // 广播给所有订阅者（2026-11-05）：`useModelCatalog` 每个 React 实例各自持有
  // picked 快照（普通 useState），ModelPicker 切模型后其余实例（ContextMeter）
  // 若收不到广播，contextWindow 会永远停在挂载时的模型上 —— 即「切换模型
  // 上下文长度不变」的根因。
  for (const listener of [...selectionListeners]) listener()
}

/**
 * 「当前模型」变化订阅（2026-11-05）。
 *
 * modelStore 本体只是 localStorage 的读/写（没有 React 状态），同一个页面里
 * `useModelCatalog` 会被挂多次（ModelPicker / ContextMeter …），各自 useState
 * 里的 picked 互不相通 —— 这里提供最小的发布/订阅，让写入方（setModelSelection）
 * 能叫醒其它实例重新读 store。
 * @returns 退订函数（useEffect 清理直接返回它）。
 */
const selectionListeners = new Set<() => void>()

export function subscribeModelSelection(listener: () => void): () => void {
  selectionListeners.add(listener)
  return () => {
    selectionListeners.delete(listener)
  }
}

/**
 * 上次展示过的模型**显示名**（`provider/model` 对得上才用）。
 *
 * 为什么需要：模型目录（`session/modelCatalog` + `settings/describe`）已改为
 * **打开模型下拉才加载**，而工具条上的模型名原本取自目录里的 `model.name`。
 * 冷启动时目录还没拉过，按钮就会退化成「选择模型」——这里存一份上次的显示名兜底，
 * 保证「没打开下拉也知道自己在用什么模型」。
 *
 * 存的是 `{provider, model, name}` 三元组：换会话/换模型后旧名字**不会串**。
 */
interface StoredModelLabel {
  readonly provider: string
  readonly model: string
  readonly name: string
}

const LABEL_KEY = 'dasep.currentModelLabel'

/** 取选择对应的显示名；没存过或与当前选择不匹配返回 null。 */
export function getModelLabel(selection: { provider: string; model: string } | null): string | null {
  if (selection === null) return null
  const value = read<StoredModelLabel | null>(LABEL_KEY, null)
  if (value === null) return null
  if (value.provider !== selection.provider || value.model !== selection.model) return null
  return value.name !== '' ? value.name : null
}

/** 记住选择对应的显示名（目录加载成功后调用）。 */
export function setModelLabel(selection: { provider: string; model: string }, name: string): void {
  if (name === '') return
  // 读/写失败都已在 read/write 内降级，这里不额外处理
  write(LABEL_KEY, { provider: selection.provider, model: selection.model, name } satisfies StoredModelLabel)
}
