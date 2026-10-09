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
 */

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
  } catch {
    return fallback
  }
}

function write(key: string, value: unknown): void {
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify(value))
  } catch {
    /* 隐私模式 / 配额限制：静默降级 */
  }
}

/** 读取「当前模型」；无或格式不合法返回 null。 */
export function getModelSelection(): StoredModelSelection | null {
  const value = read<StoredModelSelection | null>(SELECTION_KEY, null)
  if (!value || typeof value.provider !== 'string' || typeof value.model !== 'string') return null
  return value
}

/** 设置「当前模型」。 */
export function setModelSelection(value: StoredModelSelection): void {
  write(SELECTION_KEY, value)
}
