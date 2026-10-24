import { registerWorkspaceHost } from '@dasep-ai/component'
import { createRpcClient } from './client.ts'
import { getDefaultWorkspace, setDefaultWorkspace } from '../store/workspaceStore.ts'
import { pickFolderNative } from '../lib/nativeFolderPicker.ts'
import { pickFilesPaths } from '../lib/nativeFilePicker.ts'

/**
 * 组装壳侧真实 WorkspaceHost（client.ts / workspaceStore.ts / nativeFolderPicker.ts）并注册。
 *
 * dasep-component 的 useWorkspace 通过 {@link registerWorkspaceHost} 注入的宿主访问
 * DSH RPC（工作空间 / 会话 / 目录）与宿主级能力（默认工作空间、原生目录选择器）。
 * 壳在 main 启动处调用一次（须早于任何组件渲染）；未注入时共享包走空数据兜底。
 */
export function installShellWorkspaceHost(): void {
  const rpc = createRpcClient()
  registerWorkspaceHost({
    rpc: {
      listWorkspaces: () => rpc.listWorkspaces(),
      // 后端返回 SessionMetaRow（含 workspace: string | null）；这里按 WorkspaceRpc 契约
      // 只取 workspace 字段，做最小包装避免类型面泄漏。
      getSessionMeta: (sessionId) =>
        rpc.getSessionMeta(sessionId).then((row) => (row ? { workspace: row.workspace } : undefined)),
      setSessionWorkspace: (sessionId, workspace) => rpc.setSessionWorkspace(sessionId, workspace),
      createWorkspace: (path, title) => rpc.createWorkspace(path, title),
      listDirectory: (path) => rpc.listDirectory(path),
      createDirectory: (path, name) => rpc.createDirectory(path, name),
    },
    getDefaultWorkspace,
    setDefaultWorkspace,
    pickFolderNative,
    pickFilesPaths,
  })
}
