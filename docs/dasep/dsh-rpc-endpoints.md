# DSH RPC 端点完整清单（/api/<channel>/<method>）

> 生成于 2026-10-07，来源：`vendor/deepseek-harness/packages/api/*/src` 的 `@Remote` 方法
> （服务端权威注册）+ `super(ctx, …, { namespace })` 常量（channel）。
> client 侧封装参考：`packages/client/*/src/client/*`（官方 UI 组件用 `ctx.remote.<ns>.<method>()`）；
> 测试默认响应：`packages/test-support/client-runtime/src/assembly/remote-default-responses.ts`。
> 我们前端的调用入口：`dasep-desktop/src/services/client.ts`（`createDshClient` 官方 RPC / `createDasepClient` 工具 API，对外 `createRpcClient`；POST `/api/<channel>/<method>` +
> `{type:'client-request',rpcId,method,payload}` 信封，经 Vite 代理同源转发）。

**激活状态** = `config/dsh-web-pkgs.json` 的 `active-packages`。未激活的 channel 端点会 404；
要用时把对应包从 `all-packages` 拷进 `active-packages`，重跑 `pnpm dev:all` 即挂载。

## session — 已激活（@deepseek-ai/dsh-api-session-controller）

| 方法 | 说明 |
|---|---|
| `session/list` | 会话列表（SessionListItem[]） |
| `session/search` | 搜索会话 |
| `session/create` | 创建会话（SessionCreateValue） |
| `session/selectModel` | 选择模型（SessionSelectModelValue） |
| `session/initializeDefaultModel` | 初始化默认模型 |
| `session/modelCatalog` | 模型目录（ModelCatalog，默认模型 + 候选） |
| `session/canOpenWorkspacePath` | 能否打开工作区路径 |
| `session/openWorkspacePath` | 打开工作区路径 |
| `session/workspacePathApplications` | 工作区路径应用列表 |
| `session/rename` | 重命名会话 |
| `session/fork` | 派生会话 |
| `session/prompt` | 发送提示（核心对话入口） |
| `session/attachment` | 附件操作 |
| `session/updateQueue` | 更新队列 |
| `session/cancel` | 取消 |
| `session/page` | 分页（历史消息） |
| `session/projections` | 会话投影 |
| `session/file-references.list` | 引用文件列表（file-references.ts） |
| `session/skill-catalog.list` | 技能目录（skill-catalog.ts） |

## workspace — 已激活（@deepseek-ai/dsh-api-workspace-controller）

| 方法 | 说明 |
|---|---|
| `workspace/create` | 创建工作区 |
| `workspace/initializeDefault` | 初始化默认工作区 |
| `workspace/rename` | 重命名 |
| `workspace/delete` | 删除 |
| `workspace/insertBefore` | 插入到前 |
| `workspace/insertSessionBefore` | 会话插入到前 |
| `workspace/archiveSession` | 归档会话 |
| `workspace/unarchiveSession` | 取消归档 |
| `workspace/pinSession` | 固定会话 |
| `workspace/unpinSession` | 取消固定 |
| `workspace/pick` | 目录选择（directory-picker.ts） |
| `workspace/list` | 目录列表（directory-picker.ts） |
| `workspace/createDirectory` | 创建目录（directory-picker.ts） |

## settings — 未激活（要用加进 active：@deepseek-ai/dsh-api-settings-controller）

| 方法 | 说明 |
|---|---|
| `settings/describe` | 读取设置（redactSecrets: true） |
| `settings/update` | 合并更新（conflict/rejected 分类） |
| `settings/replace` | 整体替换 |
| `settings/mutate` | 路径寻址变更 |
| `settings/openSettingsDocument` | 打开设置文档 |
| `settings/credentials.describe` | 凭据读取（credentials.ts） |
| `settings/credentials.set` | 凭据写入 |
| `settings/credentials.unset` | 凭据删除 |

## account — 未激活（@deepseek-ai/dsh-api-account-controller）

| 方法 | 说明 |
|---|---|
| `account/getState` | 账号状态 |
| `account/getProfile` | 账号资料 |
| `account/getBalance` | 余额 |
| `account/getUnnotifiedBonuses` | 未通知奖励 |
| `account/ackBonusNotified` | 确认奖励已读 |
| `account/startSignIn` | 发起登录 |
| `account/cancelSignIn` | 取消登录 |
| `account/hasRunningAccountTasks` | 是否有运行中账号任务 |
| `account/signOut` | 退出登录 |

## terminal — 未激活（@deepseek-ai/dsh-api-terminal-controller）

| 方法 | 说明 |
|---|---|
| `terminal/environment` | 环境信息 |
| `terminal/shells` | 可用 shell |
| `terminal/list` | 终端列表 |
| `terminal/create` | 创建终端 |
| `terminal/write` | 写入 |
| `terminal/resize` | 调整尺寸 |
| `terminal/rename` | 重命名 |
| `terminal/close` | 关闭 |

## job — 未激活（@deepseek-ai/dsh-api-job-controller）

| 方法 | 说明 |
|---|---|
| `job/kill` | 终止任务 |

## workspaceFiles — 未激活（@deepseek-ai/dsh-api-workspace-files）

| 方法 | 说明 |
|---|---|
| `workspaceFiles/read` | 读文本文件 |
| `workspaceFiles/readBytes` | 读字节 |
| `workspaceFiles/stat` | 文件信息 |
| `workspaceFiles/list` | 目录列表 |

## client-file-upload — 已激活（@deepseek-ai/dsh-client-file-upload）

client 侧上传封装（web 端把本地文件送入会话附件流），端点路径见
`packages/client/file-upload/src/client/*`；官方 UI 里与 `session/attachment` 配合使用。

---

**验证方式**（DSH 运行中）：`POST /api/<channel>/<method>` 无 cookie → 401 = 端点已挂载；
404 = 控制器未激活（检查 active-packages + DSH 日志的 include 行）。
