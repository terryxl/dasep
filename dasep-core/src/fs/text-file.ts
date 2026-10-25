/**
 * dasep-core / fs —— 通用本地文本文件读写（在线编辑 md / txt 等用）。
 *
 * 与 tools/read-local-file.ts 的分工：
 *  - readLocalFile：按宿主绝对路径读任意文件，返回 base64（附件卡片 / 预览）；
 *  - 本文件：**编辑场景**的纯文本读写 —— 给定相对路径（relPath）安全解析到 base 目录内，
 *    读回 UTF-8 文本 / 写回 UTF-8 文本。供知识库等模块的 dirReadFile/dirWriteFile RPC 复用，
 *    不在各模块各写一份「拼路径 + 防穿越 + 读写」。
 */
import { join, resolve, sep } from 'node:path'
import { stat, readFile, writeFile } from 'node:fs/promises'

/**
 * 把相对路径安全解析到 base 目录**之内**（防路径穿越）。
 * - `..` / 绝对路径 / 分隔符异常 → 抛错；
 * - 返回 base 内的绝对路径。
 */
export function resolveInside(base: string, rel: string): string {
  const root = resolve(base)
  const target = resolve(base, rel)
  if (target !== root && !target.startsWith(root + sep)) {
    throw new Error(`路径越界（不允许访问 base 之外）：${rel}`)
  }
  return target
}

/** 读取文件为 UTF-8 文本（调用方保证是文本文件）。 */
export async function readTextFile(abs: string): Promise<string> {
  return readFile(abs, 'utf8')
}

/** 写文件为 UTF-8 文本（覆盖写）。 */
export async function writeTextFile(abs: string, content: string): Promise<void> {
  await writeFile(abs, content, 'utf8')
}

/** 获取文件 stat（不存在 / 非文件返回 null）。 */
export async function statOf(abs: string): Promise<{ size: number; mtimeMs: number; isFile: boolean } | null> {
  try {
    const st = await stat(abs)
    return { size: st.size, mtimeMs: st.mtimeMs, isFile: st.isFile() }
  } catch {
    return null
  }
}
