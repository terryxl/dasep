import { registerWorkspaceHost } from '@dasep-ai/component'
import { createRpcClient } from "@dasep-ai/component"
import { getDefaultWorkspace, setDefaultWorkspace } from '../store/workspaceStore.ts'
import { pickFolderNative } from '../lib/nativeFolderPicker.ts'
import { pickFilesPaths } from '@dasep-ai/component/src/chat-view/lib/nativeFilePicker.ts'
import { refreshSessionList } from "@dasep-ai/component"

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
      // 写库成功后刷一次侧栏会话列表：分组现在按「对话级工作空间标签」优先，不刷则
      // 用户选了工作空间、会话却要等下次窗口聚焦才挪窝。
      setSessionWorkspace: (sessionId, workspace) =>
        rpc.setSessionWorkspace(sessionId, workspace).then((row) => {
          void refreshSessionList();
          return row;
        }),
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
