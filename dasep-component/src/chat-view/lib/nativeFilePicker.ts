/**
 * 原生「选择文件」对话框（仅 Tauri 桌面壳内可用）。
 *
 * 与 lib/nativeFolderPicker.ts 同一思路：直接调本壳进程的 dialog 插件
 * （`plugin:dialog|open`），不开 DSH 的子进程窗口，保证模态属主。
 * 浏览器开发环境返回 `undefined`，由调用方回退到 `<input type="file">`。
 */

import { invoke, isTauri } from '@tauri-apps/api/core'
import { errorFields } from '../services/log.ts'
import { getDefaultLogger, sanitizeValue } from "@dasep-ai/common"

export interface FilePickerFilter {
  name: string
  extensions: string[]
}

/**
 * 打开系统文件选择器，单选一个文件。
 *
 * @param filters 可选的扩展名过滤（如技能安装包 *.zip / *.dsh / *.json）。
 * @returns 选中的文件绝对路径；用户取消返回 `null`；当前环境不具备该能力
 *          （浏览器开发环境，或壳未注册 dialog 插件）返回 `undefined`。
 */
export async function pickFileNative(
  filters?: FilePickerFilter[],
): Promise<string | null | undefined> {
  if (!isTauri()) return undefined
  const log = getDefaultLogger('dasep-ui.native-file-picker')
  try {
    const selected = await invoke<string | string[] | null>('plugin:dialog|open', {
      options: {
        directory: false,
        multiple: false,
        title: '选择文件',
        filters,
      },
    })
    const path = typeof selected === 'string' ? selected : null
    if (path) {
      log.info('已通过原生对话框选择文件', {
        op: 'pick',
        where: 'lib/nativeFilePicker.ts#pickFileNative',
        fields: { path },
      })
    }
    return path
  } catch (err) {
    log.warn('打开系统文件选择器失败（回退浏览器）', {
      op: 'open',
      where: 'lib/nativeFilePicker.ts#pickFileNative',
      fields: errorFields(err),
    })
    return undefined
  }
}

/* ── 附件上传：多选 + 读字节 → File（DSH 附件上传只收字节，不收路径） ── */

/** 常见扩展名 → MIME（仅服务图片缩略图预览与类型图标；未命中回退空串）。 */
const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  avif: 'image/avif',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  zip: 'application/zip',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

/** 由文件名推断 MIME（无扩展名 / 未知类型返回空串，前端按「非图片」处理）。 */
function mimeOf(name: string): string {
  const i = name.lastIndexOf('.')
  return i >= 0 ? (MIME_BY_EXT[name.slice(i + 1).toLowerCase()] ?? '') : ''
}

/** 取路径最后一段作为文件名（Windows 反斜杠 / POSIX 斜杠都认）。 */
function fileNameOf(path: string): string {
  return path.split(/[\\/]/).pop() || path
}

/** 一枚由系统文件选择器选出、并已读成 `File` 的待发送附件。 */
export interface PickedFile {
  readonly name: string
  readonly file: File
}

/**
 * 打开系统文件选择器（**可多选**），把选中文件读成前端 `File`。
 *
 * 与 {@link pickFileNative} 的分工：后者只回路径（「只要路径」的场景，如技能安装包）；
 * 本函数额外用壳命令 `read_file_bytes` 取回**原始字节**再组装 `File` —— 因为 DSH 的
 * 附件上传只收字节、不收路径。之后走与拖拽完全相同的附件链路（暂存 → 发送时上传）。
 *
 * @param defaultPath 对话框**起始目录**（通常传当前工作空间绝对路径）；缺省时用系统默认目录。
 * @returns 选中文件数组（**空数组 = 用户取消**）；`undefined` = 当前环境不具备原生选择能力
 *          （浏览器开发环境 / 壳未注册 dialog 插件），调用方应回退到 `<input type="file">`。
 */
export async function pickFilesNative(
  defaultPath?: string | null,
): Promise<PickedFile[] | undefined> {
  if (!isTauri()) return undefined
  const log = getDefaultLogger('dasep-ui.native-file-picker')
  try {
    const options: Record<string, unknown> = {
      directory: false,
      multiple: true,
      title: '上传文件或图片',
    }
    // 起始目录：只有给了绝对路径才设（路径不存在时由对话框自行回退到系统默认）。
    if (defaultPath) options.defaultPath = defaultPath
    const selected = await invoke<string | string[] | null>('plugin:dialog|open', { options })
    if (selected === null) return [] // 用户取消
    const paths = Array.isArray(selected) ? selected : [selected]
    const out: PickedFile[] = []
    for (const path of paths) {
      const name = fileNameOf(path)
      const bytes = await readFileBytes(path)
      out.push({ name, file: new File([bytes], name, { type: mimeOf(name) }) })
    }
    log.info('已通过原生对话框选择文件（多选）', {
      op: 'pick',
      where: 'lib/nativeFilePicker.ts#pickFilesNative',
      fields: { count: out.length, names: sanitizeValue(out.map((p) => p.name)) },
    })
    return out
  } catch (err) {
    log.warn('打开系统文件选择器失败（回退浏览器）', {
      op: 'open',
      where: 'lib/nativeFilePicker.ts#pickFilesNative',
      fields: errorFields(err),
    })
    return undefined
  }
}

/** 当前环境是否能读本地绝对路径的字节（= 桌面壳内；浏览器开发环境不行，只能靠 File 对象）。 */
export function canReadLocalFiles(): boolean {
  return isTauri();
}

/**
 * 打开系统文件选择器，**多选文件，只回绝对路径**（不读字节）。
 *
 * 用于「只要路径、要落盘到知识库本体目录」的场景（知识库手动上传：后端复制源文件 →
 * `~/.dasep/storage/knowledge/local/` 再摄取）。与 {@link pickFilesNative}（读字节组装 File，
 * 走附件上传链路）分工：此处路径即落盘来源，不走附件链路。
 *
 * @param defaultPath 对话框起始目录；缺省用系统默认。
 * @returns 选中文件**绝对路径数组**（**空数组 = 用户取消**）；`undefined` = 环境不具备原生
 *          选择能力（浏览器开发环境 / 壳未注册 dialog 插件），调用方应回退到 `<input type="file">`。
 */
export async function pickFilesPaths(defaultPath?: string | null): Promise<string[] | undefined> {
  if (!isTauri()) return undefined
  const log = getDefaultLogger('dasep-ui.native-file-picker')
  try {
    const options: Record<string, unknown> = {
      directory: false,
      multiple: true,
      title: '选择文件',
    }
    if (defaultPath) options.defaultPath = defaultPath
    const selected = await invoke<string | string[] | null>('plugin:dialog|open', { options })
    if (selected === null) return [] // 用户取消
    const paths = Array.isArray(selected) ? selected : [selected]
    log.info('已通过原生对话框选择文件路径（多选）', {
      op: 'pick',
      where: 'lib/nativeFilePicker.ts#pickFilesPaths',
      fields: { count: paths.length, paths: sanitizeValue(paths) },
    })
    return paths
  } catch (err) {
    log.warn('打开系统文件选择器失败（回退浏览器）', {
      op: 'open',
      where: 'lib/nativeFilePicker.ts#pickFilesPaths',
      fields: errorFields(err),
    })
    return undefined
  }
}

/**
 * 把一批**本地绝对路径**读成前端 `File`。
 *
 * 用于「只拿到路径、拿不到 File」的入口 —— 目前是粘贴 `file://` URI（资源管理器复制文件，
 * 见 `lib/clipboardFiles.ts`）；与 {@link pickFilesNative} 共用壳命令 `read_file_bytes`，
 * 读出来的结果走完全相同的附件链路（暂存 → 发送时上传）。
 *
 * @returns 读出的文件数组；浏览器环境（无法读路径）返回空数组。
 *          单个路径读失败会抛出，由调用方决定提示方式。
 */
export async function filesFromPaths(paths: readonly string[]): Promise<PickedFile[]> {
  if (!isTauri()) return [];
  const out: PickedFile[] = [];
  for (const path of paths) {
    const name = fileNameOf(path);
    const bytes = await readFileBytes(path);
    out.push({ name, file: new File([bytes], name, { type: mimeOf(name) }) });
  }
  return out;
}

/**
 * 调壳命令读取文件原始字节。
 * Tauri 对 `tauri::ipc::Response` 的 Raw 响应在 JS 侧落到 `ArrayBuffer`；
 * 若某些平台回落成数字数组，这里也一并兼容。
 */
async function readFileBytes(path: string): Promise<Uint8Array<ArrayBuffer>> {
  const raw = await invoke<ArrayBuffer | number[]>('read_file_bytes', { path })
  return raw instanceof ArrayBuffer ? new Uint8Array(raw) : Uint8Array.from(raw)
}