/**
 * 工作空间的「当前 / 默认工作空间」指针。
 *
 * 从设置页起，这个指针落 **DSH settings 存储**（命名空间 `dasep-models` 的
 * `defaultWorkspace` 字段，见 host/dasep-models.ts）——与聊天窗创建/登记的工作空间
 * 同沉淀在 DSH 侧（settings.yaml，`applies=live`，写即生效、重启不丢）。
 *
 * localStorage 只作**镜像 + 兜底**：
 * - 读：优先 settings/describe（DSH 真源）；describe 不可用（如 settings-controller
 *   未挂载的纯浏览器环境）时回落 localStorage 镜像；
 * - 写：先写镜像保证本地即时可用，再异步写 DSH（失败静默，下次写入自动带全量字段）。
 *
 * 为什么不用 localStorage 当真源：它随 webview profile 走，清缓存/换 profile 就丢；
 * 工作空间本身在 DSH 侧，指针分两处存会越走越乱。
 */

import { createRpcClient } from '../dsh/client.ts'
import { SETTINGS_NS, type SettingsJsonValue } from '../dsh/types.ts'

const client = createRpcClient()

/** localStorage 镜像键（只读兜底 / 写前同步）。 */
const MIRROR_KEY = "dasep.currentWorkspace"

/** 「当前/默认工作空间」指针。 */
export interface CurrentWorkspace {
  /** 目录绝对路径（DSH 判定工作空间归属用的就是 path）。 */
  readonly path: string
  /** `workspace/create` 返回的 id（仅经我们登记过时才有）。 */
  readonly workspaceId?: string
  /** 项目名（创建项目时用户填的；选中历史项时没有，界面回落到目录名）。 */
  readonly name?: string
}

function readMirror(): CurrentWorkspace | null {
  try {
    const raw = globalThis.localStorage?.getItem(MIRROR_KEY)
    const value = raw ? (JSON.parse(raw) as { path?: unknown } | null) : null
    return value && typeof value.path === 'string' && value.path ? (value as CurrentWorkspace) : null
  } catch {
    return null
  }
}

function writeMirror(value: CurrentWorkspace): void {
  try {
    globalThis.localStorage?.setItem(MIRROR_KEY, JSON.stringify(value))
  } catch {
    /* 隐私模式 / 配额限制：静默降级 */
  }
}

/** 从 settings 文档里取 `defaultWorkspace`（取不到返回 null）。 */
function fromDocument(
  value: unknown,
): CurrentWorkspace | null {
  if (typeof value !== 'object' || value === null) return null
  const doc = value as { path?: unknown; name?: unknown; workspaceId?: unknown }
  if (typeof doc.path !== 'string' || !doc.path) return null
  return {
    path: doc.path,
    ...(typeof doc.workspaceId === 'string' && doc.workspaceId ? { workspaceId: doc.workspaceId } : {}),
    ...(typeof doc.name === 'string' && doc.name ? { name: doc.name } : {}),
  }
}

/** 指针落库的完整对象（三个键始终带上，避免 settings 逐层合并时残留旧值）。 */
function toDocument(value: CurrentWorkspace): Record<string, unknown> {
  return {
    path: value.path,
    name: value.name ?? '',
    workspaceId: value.workspaceId ?? '',
  }
}

/**
 * 读取「默认工作空间」。
 * 真源 = DSH settings 文档（`dasep-models.defaultWorkspace`）；读失败回落 localStorage 镜像。
 */
export async function getCurrentWorkspace(): Promise<CurrentWorkspace | null> {
  try {
    const describe = await client.describeSettings()
    const ns = describe.namespaces.find((n) => n.ns === SETTINGS_NS.dasepModels)
    return fromDocument(ns?.value.defaultWorkspace)
  } catch {
    return readMirror()
  }
}

/**
 * 设置「默认工作空间」。
 * 先落 localStorage 镜像（本地立即可用），再异步写 DSH settings（merge 语义，
 * 复用 models 写入的同一乐观锁 revision）；DSH 不可用时静默降级为仅镜像。
 */
export async function setCurrentWorkspace(value: CurrentWorkspace): Promise<void> {
  writeMirror(value)
  try {
    const describe = await client.describeSettings()
    const ns = describe.namespaces.find((n) => n.ns === SETTINGS_NS.dasepModels)
    await client.updateSettings(
      SETTINGS_NS.dasepModels,
      { defaultWorkspace: toDocument(value) } as unknown as Record<string, SettingsJsonValue>,
      ns?.revision,
    )
  } catch {
    /* 未挂 settings 控制器等：先只落镜像，等下次写入自带全量字段再同步 */
  }
}