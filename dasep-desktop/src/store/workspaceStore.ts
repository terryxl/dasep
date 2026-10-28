/**
 * 工作空间的「当前 / 默认工作空间」指针。
 *
 * 落盘位置：**桌面端自身偏好配置**（dasep-config 桥 → 独立 yml
 * `~/.dasep/dasep-desktop/config.yml`，见 host/dasep-config.ts）。
 *
 * 为什么不再走 DSH settings：
 *   旧实现把指针写进 DSH `dasep-models.defaultWorkspace`，而 DSH 把用户段回写到
 *   cordis.patch.yml，该文件每次 dev-all 重启都会被整体重写 → 设置重启即丢。
 *   「默认工作空间」是咱们桌面端自己的偏好，不该绕道 DSH，于是改用独立的 config 桥。
 *
 * localStorage 只作**镜像 + 兜底**：
 * - 读：优先 getDesktopConfig（真源）；桥不可用（如宿主未加载）时回落 localStorage 镜像；
 * - 写：先落镜像保证本地即时可用，再异步写 config 桥（失败静默，下次写入自动带全量字段）。
 *
 * 日志：所有 catch 分支都落 `~/.dasep/logs/<日期>/app.log`（scope `dasep-ui.workspace`），
 * 带 `op` / `where` / 错误 stack。localStorage 读失败是**预期回退**（隐私模式），记 debug；
 * 写失败与桥失败是「配置没保存住」的信号，记 warn。
 */

import { createRpcClient } from "@dasep-ai/component"
import { errorFields } from '@dasep-ai/component/src/chat-view/services/log.ts'
import { getDefaultLogger } from "@dasep-ai/common"

const client = createRpcClient()
const log = getDefaultLogger('dasep-ui.workspace')
const WHERE = 'store/workspaceStore.ts'

/** localStorage 镜像键（只读兜底 / 写前同步）。 */
const MIRROR_KEY = "dasep.currentWorkspace"

/** 「当前/默认工作空间」指针。 */
export interface CurrentWorkspace {
  /** 目录绝对路径（判定工作空间归属用的就是 path）。 */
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
  } catch (err) {
    log.debug('读取 localStorage 镜像失败，回退 null', {
      op: 'read',
      where: `${WHERE}#readMirror`,
      fields: errorFields(err),
    })
    return null
  }
}

function writeMirror(value: CurrentWorkspace): void {
  try {
    globalThis.localStorage?.setItem(MIRROR_KEY, JSON.stringify(value))
  } catch (err) {
    // 隐私模式 / 配额限制：静默降级（但写失败=配置没本地暂存，留痕便于排查）
    log.warn('写入 localStorage 镜像失败（默认工作空间未本地暂存）', {
      op: 'write',
      where: `${WHERE}#writeMirror`,
      fields: errorFields(err, { path: value.path }),
    })
  }
}

/** 从配置对象里取 `defaultWorkspace`（取不到返回 null）。 */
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

/** 指针落库的完整对象（三个键始终带上，避免浅合并时残留旧值）。 */
function toDocument(value: CurrentWorkspace): Record<string, unknown> {
  return {
    path: value.path,
    name: value.name ?? '',
    workspaceId: value.workspaceId ?? '',
  }
}

/**
 * 读取「默认工作空间」。
 * 真源 = config 桥（`~/.dasep/dasep-desktop/config.yml` 的 `defaultWorkspace`）；
 * 桥读不到时回落 localStorage 镜像。
 */
export async function getDefaultWorkspace(): Promise<CurrentWorkspace | null> {
  try {
    const config = await client.getDesktopConfig()
    const dw = (config as Record<string, unknown>).defaultWorkspace
    return fromDocument(dw)
  } catch (err) {
    log.warn('读取默认工作空间失败，回退本地镜像', {
      op: 'read',
      where: `${WHERE}#getDefaultWorkspace`,
      fields: errorFields(err),
    })
    return readMirror()
  }
}

/**
 * 设置「默认工作空间」。
 * 先落 localStorage 镜像（本地立即可用），再异步写 config 桥（顶层键整体替换，
 * 落盘即生效、重启不丢）；桥不可用时静默降级为仅镜像。
 */
export async function setDefaultWorkspace(value: CurrentWorkspace): Promise<void> {
  log.debug('设置默认工作空间', { op: 'config', where: `${WHERE}#setDefaultWorkspace`, fields: { path: value.path } })
  writeMirror(value)
  try {
    await client.setDesktopConfig({ defaultWorkspace: toDocument(value) })
  } catch (err) {
    // 宿主桥未加载等：先只落镜像，等下次写入自动带全量字段再同步
    log.warn('保存默认工作空间到 config 桥失败（仅落本地镜像）', {
      op: 'config',
      where: `${WHERE}#setDefaultWorkspace`,
      fields: errorFields(err, { path: value.path }),
    })
  }
}
