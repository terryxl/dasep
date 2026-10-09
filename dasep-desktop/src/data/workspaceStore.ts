/**
 * 工作空间的「当前指针」（localStorage 持久化）。
 *
 * DSH 没有「当前工作空间」这个概念：它只认 `workspace/create` 登记过的目录，
 * 以及由会话 `cwd` 反推出的「最近使用」。所以这里只保存用户最后一次选择/创建的
 * 那个目录，作为本 UI 的「当前」，纯前端状态。
 *
 * 「历史列表」不在这里缓存 —— 它取自 DSH 真实数据（`client.recentWorkspaces()`）：
 * 只有真正在该目录下创建过会话的工作空间才算「用过」。
 */

const CURRENT_KEY = 'dasep.currentWorkspace'

/** 「当前工作空间」指针。 */
export interface CurrentWorkspace {
  /** 目录绝对路径（DSH 判定工作空间归属用的就是 path）。 */
  readonly path: string
  /** `workspace/create` 返回的 id（仅经我们登记过时才有）。 */
  readonly workspaceId?: string
  /** 项目名（创建项目时用户填的；选中历史项时没有，界面回落到目录名）。 */
  readonly name?: string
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

/** 读取「当前工作空间」（最后一次选择/创建）；无或旧格式返回 null。 */
export function getCurrentWorkspace(): CurrentWorkspace | null {
  const value = read<CurrentWorkspace | null>(CURRENT_KEY, null)
  return value && typeof value.path === 'string' ? value : null
}

/** 设置「当前工作空间」。 */
export function setCurrentWorkspace(value: CurrentWorkspace): void {
  write(CURRENT_KEY, value)
}
