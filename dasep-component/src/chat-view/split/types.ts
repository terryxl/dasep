/**
 * 右侧分屏的「目标」与其展示口径（壳 Chat 页与数字员工单聊/群聊共用）。
 *
 * 只放**纯函数与类型**：不 import React，不碰 DOM，谁都能安全引用。
 */

/**
 * 分屏要展示的目标：外链网页 或 本地文件。
 *
 * - `url`：模型回复里的网址（`http(s)://…`）。
 * - `file`：模型回复里的本地文件（`E:\…\a.md`、`src/main.ts`），`line` 来自 `#L24` 这类链接。
 */
export type SplitTarget = { kind: 'url'; url: string } | { kind: 'file'; path: string; line?: number }

/** 一个分屏 tab：`id` 稳定（React key / 激活判定），`target` 决定渲染内容。 */
export interface SplitTab {
  id: string
  target: SplitTarget
}

/** 能在分屏里直接按文本渲染的扩展名（其余交给系统默认程序）。 */
export const TEXT_EXT = new Set([
  'md', 'markdown', 'txt', 'log', 'json', 'jsonc', 'yml', 'yaml', 'toml', 'ini', 'conf', 'env',
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'c', 'h',
  'cpp', 'hpp', 'cs', 'php', 'css', 'scss', 'less', 'html', 'htm', 'sql', 'sh', 'ps1', 'bat',
  'xml', 'vue', 'svelte', 'gradle', 'cmake', 'diff', 'patch',
])

export const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico'])

/** 取扩展名（小写，不含点）。 */
export function extOf(name: string): string {
  const i = name.lastIndexOf('.')
  return i >= 0 ? name.slice(i + 1).toLowerCase() : ''
}

/** 文件名（路径最后一段）。 */
export function baseNameOf(path: string): string {
  return path.split(/[\\/]/).pop() ?? path
}

/** tab 去重键：网址按完整 url，文件按路径（大小写不敏感，Windows 风格）。 */
export function splitTabKeyOf(t: SplitTarget): string {
  return t.kind === 'url' ? `url:${t.url}` : `file:${t.path.toLowerCase()}`
}

/** tab 上显示的名字：文件 = 文件名；网址 = 域名（解析失败退回原串）。 */
export function splitTabLabel(t: SplitTarget): string {
  if (t.kind === 'file') return baseNameOf(t.path)
  try {
    return new URL(t.url).host
  } catch {
    return t.url
  }
}

/** tab 悬浮提示：完整路径 / 完整地址。 */
export function splitTabTitle(t: SplitTarget): string {
  return t.kind === 'file' ? t.path : t.url
}
