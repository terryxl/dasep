/**
 * 原生「选择文件」对话框（仅 Tauri 桌面壳内可用）。
 *
 * 与 lib/nativeFolderPicker.ts 同一思路：直接调本壳进程的 dialog 插件
 * （`plugin:dialog|open`），不开 DSH 的子进程窗口，保证模态属主。
 * 浏览器开发环境返回 `undefined`，由调用方回退到 `<input type="file">`。
 */

import { invoke, isTauri } from '@tauri-apps/api/core'
import { errorFields, uiLogger } from '../dsh/log.ts'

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
  const log = uiLogger('dasep-ui.native-file-picker')
  try {
    const selected = await invoke<string | string[] | null>('plugin:dialog|open', {
      options: {
        directory: false,
        multiple: false,
        title: '选择文件',
        filters,
      },
    })
    return typeof selected === 'string' ? selected : null
  } catch (err) {
    log.warn('打开系统文件选择器失败（回退浏览器）', {
      op: 'open',
      where: 'lib/nativeFilePicker.ts#pickFileNative',
      fields: errorFields(err),
    })
    return undefined
  }
}