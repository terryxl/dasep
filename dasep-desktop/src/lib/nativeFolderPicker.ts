/**
 * 原生「选择文件夹」对话框（仅 Tauri 桌面壳内可用）。
 *
 * 为什么不用 DSH 的 `directoryPicker/pick`：
 * 1. 那个后端由 DSH 进程**另起子进程**开系统窗口，与我们窗口没有属主关系 → 不是模态，
 *    点应用窗口就会把它盖住（页面侧无法阻止）；
 * 2. `pick` 只认 native 能力，而浏览目录用的 `list`/`createDirectory` 只认 browse 能力，
 *    二者在同一个 `ctx.directoryPicker` 服务上**二选一**，不能并存。
 *
 * 所以这里直接调**本壳进程**的对话框插件：主窗口是属主 → 真正的模态子对话框，
 * 既不会被盖住，也不占用 DSH 的目录选择服务（browse 后端照常供自绘浏览器使用）。
 */

import { invoke, isTauri } from '@tauri-apps/api/core'
import { errorFields } from '@dasep-ai/component/src/chat-view/services/log.ts'
import { getDefaultLogger } from "@dasep-ai/common"

/**
 * 打开系统文件夹选择器。
 *
 * @returns 选中的绝对路径；用户取消返回 `null`；当前环境不具备该能力
 *          （浏览器开发环境，或壳未注册 dialog 插件）返回 `undefined`，
 *          调用方据此回退到页面内目录浏览器。
 */
export async function pickFolderNative(): Promise<string | null | undefined> {
  if (!isTauri()) return undefined
  const log = getDefaultLogger('dasep-ui.native-folder-picker')
  try {
    // 直接发插件的 IPC 命令（`plugin:<name>|<command>`），不引 npm 侧的
    // `@tauri-apps/plugin-dialog` 包装包 —— 为一个小封装多一个依赖不值当。
    const selected = await invoke<string | string[] | null>('plugin:dialog|open', {
      options: { directory: true, multiple: false, title: '选择文件夹' },
    })
    return typeof selected === 'string' ? selected : null
  } catch (err) {
    // 插件未注册 / 权限未授予 / 环境不支持：不是致命错误，交给调用方走回退路径
    log.warn('打开系统文件夹选择器失败（回退浏览器）', { op: 'open', where: 'lib/nativeFolderPicker.ts#pickFolderNative', fields: errorFields(err) })
    return undefined
  }
}
