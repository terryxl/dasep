/**
 * DshClient / DasepClient / createRpcClient —— DASEP Desktop 调后端的标准适配层。
 *
 * 分两层，页面只经 `createRpcClient()` 拿组合客户端：
 * 1. `createDshClient()` —— DSH 官方 @Remote 端点（channel=`session`）；
 * 2. `createDasepClient()` —— DASEP 工具 API（channel=`dasep`，独立于官方 RPC，
 *    由 `dasep-desktop/host/dasep-tools.ts` 插件承载，见 docs/dasep/tools-api.zh.md）。
 *
 * 范式（后续新增功能照此扩展）：
 * 1. 页面代码只依赖本文件暴露的方法，不直接拼 RPC；
 * 2. 官方方法 = 一个 DSH @Remote 端点；工具方法 = 一个 dasep channel 方法，
 *    方法名与 payload 集中管理在这里；
 * 3. 上游接口变更时，只需改本文件 + types.ts 两处。
 *
 * 端点来源（只读参考 vendor/deepseek-harness）：
 * - session/modelCatalog、session/create、session/selectModel、session/list
 *   → packages/api/session-controller/src/index.ts（@Remote 装饰器）
 * - directoryPicker/list、directoryPicker/createDirectory、workspace/create
 *   → packages/api/workspace-controller/src/{directory-picker,index}.ts
 *   （directoryPicker 由 patch 挂的 dsh-host-directory-picker-browse 供能；
 *     pick 需 native 能力，本方案不挂 native，故不暴露）
 * - commands/list → packages/interaction/commands/src/index.ts（`@Remote list`，
 *   **agent-scoped**：args 里必须带 agentId = sessionId）
 * - skills/list → packages/api/session-controller/src/skill-catalog.ts（args.request.sessionId）
 * 注意：RPC 端点一律用「斜杠」格式 `<namespace>/<method>`（与官方
 * createWebConnectionRpc 的 route 拼装一致），点分形式会被服务端拒配。
 */

import { createDshRpc, type DshRpcCaller } from './rpc.ts'
// 询问确认弹层的 UI 契约（type-only，编译期擦除，不产生运行时循环依赖）。
import type { AskAnswer, AskRequest, AskRespondResult } from '../../components/QuestionOverlay.tsx'
// 运行时值（channel/方法名常量）+ 类型同走裸包名 `dasep-common`：常量是纯浏览器安全文件
// （经 vite alias 的 dist/ui 浏览器入口解析，不会把 common 顶层 index 链拖进 bundle）；
// 类型 type-only 编译期擦除。
import { DASEP_TOOLS_CHANNEL, getDefaultLogger, DASEP_TOOLS_METHODS, type DasepLogEntry, type DasepLogWriteResult, type GetLogLevelResult, type RevealPathResult, type UploadDayLogsResult, type ReadAttachmentResult, type OpenFileAtLineResult, type ReadLocalFileResult, type SessionMetaRow, type MessageMetaRow, type SessionChatMode, type ApprovalAskView, type ApprovalRespondResult, type ApprovalTicketListResult, type ApprovalTicketRespondResult, type ApprovalTicketDeleteResult, type DshCancelRequest, type DshCancelValue, type DshFollowFrame, type DshFollowRequest, type DshJsonValue, type DshPage, type DshPageRequest, type DshPromptRequest, type DshPromptValue, type DshProjectionsRequest, type DshUpdateQueueRequest, type DshUpdateQueueValue, type PromptRecord, type SkillRecord, type ConnectorProfile, type ConnectorInstance, type ConnectorInstanceConfig, type PluginBundleInfo, type PluginInfo, type PluginRegistries, type PluginSpecInspection, type PluginInstallOutcome, type PluginChangeResult, type PluginInstallCancellation } from '@dasep-ai/common'
// 桌面版本地方法契约（src 内，vite 解析根内；含运行时常量，见文件头说明）。
import { DASEP_LOCAL_METHOD_STAT_LOCAL_FILE, type StatLocalFileResult } from './stat-local-file.ts'
import { DASEP_LOCAL_METHOD_LIST_LOCAL_DIR, type ListLocalDirResult } from './list-local-dir.ts'
import { errorFields } from './log.ts'
/* ── 模块 channel 常量（第二步业务审批架构迁移）─────────────────────────────
 *
 * dasep-business 模块的 channel/方法常量**只在模块内**（backend/business-rpc.ts 与
 * frontend 各一份，靠模块内约定对齐），不放进 dasep-common —— 企业业务是独立模块。
 * 这里与 dasep-business 模块的 `backend/src/business-rpc.ts` 的 `BUSINESS_CHANNEL`
 * 同源；模块审核 channel 与 backend apply() 里 `registry.register({ approvalChannel })`
 * 同源。接云端后换上游常量，前端调用点不动。
 * -------------------------------------------------------------------------- */
/** 业务模块审核 channel（与 backend 注册表单例 approvalChannel='dasep.business.approval' 同源）。 */
const BUSINESS_APPROVAL_CHANNEL = 'dasep.business.approval'
/** 业务审核单裁决方法（模块 channel 的 ticket/respond；入参 taskId/approve/comment 语义不变）。 */
const BUSINESS_APPROVAL_TICKET_RESPOND_METHOD = `${BUSINESS_APPROVAL_CHANNEL}/ticket/respond`
/** 业务审核单删除方法（模块 channel 的 ticket/delete；只删单据记录，不回退业务数据）。 */
const BUSINESS_APPROVAL_TICKET_DELETE_METHOD = `${BUSINESS_APPROVAL_CHANNEL}/ticket/delete`
// 任务中心线上契约（与 host/task-center/dasep-job-bridge.ts 字符串镜像，见 types.ts 末段）。
import type {
  AssetAuthListResult,
  AssetAuthView,
  CloudLinkStatus,
  DasepCommandMeta,
  TaskFollowValue,
  TaskGateAcquireValue,
  TaskGateConfigInput,
  TaskGateReleaseValue,
  TaskGateRenewValue,
  TaskGateReorderValue,
  TaskGateStatus,
  TaskKillValue,
  TaskListValue,
} from './types.ts'
// DSH 聊天 / 实时流 契约（dasep-common 契约层，浏览器安全）。
import { getSharedStreamClient, type DshStreamClient, type DshStreamError } from './stream.ts'
import type {
  CommandDescriptor,
  CredentialInfo,
  LlmDiscoveredModel,
  LlmModelDiscoveryRequest,
  LlmProviderInfo,
  ModelCatalog,
  SessionCreateRequest,
  SessionCreateValue,
  SessionForkRequest,
  SessionForkValue,
  SessionListItem,
  SessionListValue,
  SessionSelectModelRequest,
  SessionSelectModelValue,
  SettingsDescribeValue,
  SettingsJsonValue,
  SettingsNamespaceView,
  SettingsPathOpView,
  SkillEntry,
  SkillListValue,
} from './types.ts'

/** `llm/listConfigurableProviders` 的一个条目（vendor `LlmConfigurableProvider`）。 */
export interface LlmConfigurableProvider {
  /** pi-ai 路由 id（= settings 里 providers 字典的键）。 */
  readonly provider: string
  /** 展示名。 */
  readonly displayName: string
  /** 该路由档案所在的 settings 命名空间（恒为 `llm-pi-ai`）。 */
  readonly settingsNs: string
  /** 档案在命名空间内的路径（`['providers', <provider>]`）。 */
  readonly settingsPath: readonly string[]
  /** 用户是否已写过该路由的档案（false = catalog 里有、但没配过）。 */
  readonly declared: boolean
}

/** DSH 工作空间视图（vendor .../workspace-controller/src/types.ts 的 WorkspaceView 子集）。 */
export interface WorkspaceView {
  workspaceId: string
  path: string
  title: string
  sessionIds: readonly string[]
  createdAt: string
  updatedAt: string
}

/** workspace/create 返回值（WorkspaceView + 是否本次新建）。 */
export interface WorkspaceCreateValue {
  workspace: WorkspaceView
  created: boolean
}

/** workspace/delete 返回值（vendor WorkspaceDeleteValue 子集）。 */
export interface WorkspaceDeleteValue {
  readonly deleted: true
}

/** workspace/rename 返回值（只带被改的那一行）。 */
export interface WorkspaceValue {
  workspace: WorkspaceView
}

/** session/openWorkspacePath 返回值（宿主已把路径交给本机打开器）。 */
export interface SessionOpenWorkspacePathValue {
  readonly opened: true
}

/**
 * dasep-workspaces 桥 `list` 的返回值（host/dasep-workspaces.ts）。
 *
 * 语义 = DSH 工作空间**注册表**全量（display order：新登记在前）：只有
 * `workspace/create` 创建/登记过的目录才在列；仅开过会话、没登记过的目录
 * 不是工作空间，不入列 —— 与旧「最近使用（开过会话）」是两种口径。
 */
export interface WorkspaceListValue {
  /** 全部已登记工作空间。 */
  readonly workspaces: readonly WorkspaceView[]
}

/**
 * 路径等价键：Windows 大小写不敏感，统一分隔符并去掉尾斜杠。
 * UI 侧判定「当前工作空间」与列表项是否同一目录时也应使用它。
 */
export function workspacePathKey(path: string): string {
  return path.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

export interface DirectoryEntry {
  /** 行内展示名（文件系统根的那一档面包屑放完整路径）。 */
  name: string
  /** 绝对路径——客户端不要自己拼路径段。 */
  path: string
  /** 宿主平台的隐藏约定（POSIX 上以点开头）；是否展示由客户端决定。 */
  hidden: boolean
}

/** 一层目录列表 + 其祖先链（vendor .../host/directory-picker/src/types.ts 的 DirectoryListing）。 */
export interface DirectoryListing {
  /** 被列出的目录绝对路径。 */
  path: string
  /** 宿主机账户的家目录（面包屑的 Home 锚点）。 */
  home: string
  /** 从文件系统根到当前目录（含）的祖先链，每一档都是可跳转目标。 */
  crumbs: DirectoryEntry[]
  /** 直接子目录，按名称排序（含指向目录的符号链接）。 */
  entries: DirectoryEntry[]
  /** 后端在完整结果上限处截断了 entries（缺失的是名称排序的尾部）。 */
  truncated: boolean
}

/**
 * `@` 引用的一枚候选（vendor packages/context/file-reference/src/types.ts）。
 * 路径是**工作区相对路径**（宿主机绝对路径也允许），语义见 FILE_REFERENCE_PROMPT：
 * 尾斜杠 = 目录（内容有意义时该去列它），其余 = 文件（该用 read 工具读）。
 */
export interface FileReferenceCandidate {
  /** 用户可读、可直接写进提示词的路径。 */
  path: string
  /** 目录保持补全打开；文件用它收尾那次 mention。 */
  kind: 'file' | 'directory'
}

/** DSH 官方控制器通道前缀（与官方客户端一致）。 */
const CHANNEL = 'session'

const log = getDefaultLogger('dasep-ui.rpc-client')
/** 工作空间 / 目录选择器 控制器通道（DSH @Remote 端点）。 */
const WORKSPACE_CHANNEL = 'workspace'
const DIRECTORY_PICKER_CHANNEL = 'directoryPicker'
/** `@` 引用发现通道（vendor session-controller 的 SessionFileReferences，namespace `fileReferences`）。 */
const FILE_REFERENCES_CHANNEL = 'fileReferences'
/** 命令注册表通道（vendor packages/interaction/commands，服务名 `commands`）。 */
const COMMANDS_CHANNEL = 'commands'
/** Skill 目录通道（vendor session-controller 的 `sessionSkillCatalog` 服务，命名空间 `skills`）。 */
const SKILLS_CHANNEL = 'skills'
/**
 * 设置文档通道（vendor packages/api/settings-controller，命名空间 `settings`）。
 *
 * 依赖 profile patch 里挂 `@deepseek-ai/dsh-api-settings-controller`（见
 * config/dsh-web-pkgs.json 的 active-packages）；未挂时端点 404。该控制器同时
 * 顺带挂出 `credentials` 命名空间。
 */
const SETTINGS_CHANNEL = 'settings'
/**
 * 凭证通道（vendor `CredentialsController`，与 `settings` 同包挂载 ——
 * 见 packages/api/settings-controller/src/credentials.ts）。
 *
 * 三条方法：`describe(refs)`（批量查状态，**永不返明文**）/ `set(ref, value)` /
 * `unset(ref)`。引用名须匹配 `^[A-Za-z_][A-Za-z0-9_]*$`。
 */
const CREDENTIALS_CHANNEL = 'credentials'
/** dasep-workspaces 桥通道（host/dasep-workspaces.ts，与官方 RPC 无关的 dasep channel）。 */
const DASEP_WORKSPACES_CHANNEL = 'dasep-workspaces'
/**
 * dasep-sessions 桥通道（host/dasep-sessions.ts）：会话列表**瘦身**端点。
 *
 * 官方 `session/list` 是首屏 198 KB 全量（`projections` 占 60.8%、281 行里 93% 是数字员工/
 * 团队会话），而侧栏只消费 id/标题/时间/状态。本通道按 cwd 剔除员工/团队会话，只带
 * `title` / `sessionListMetadata` 两个投影键 → 约 20 行 4–10 KB。
 * 失败或未装配时自动回落官方 `session/list`（见 `listSessions`），不留单点。
 */
const DASEP_SESSIONS_CHANNEL = 'dasep-sessions'
/** dasep-config 桥通道（host/dasep-config.ts，桌面端自身偏好配置，独立 yml 存储）。 */
const DASEP_CONFIG_CHANNEL = 'dasep-config'
/**
 * dasep-cloud 桥（云链接状态**只读**，/api/dasep-cloud/*）。
 * 真源在 **dasep-host 进程**（登录态 + 全局 HTTP 客户端），本桥读它写的公告板快照并按 TTL
 * 判新鲜度（过期即「未连云」）—— 见 dasep-desktop/host/dasep-cloud.ts 与 host/cloud-link.ts。
 */
const DASEP_CLOUD_CHANNEL = 'dasep-cloud'
/** dasep-asset-auth 桥（资产授权态，/api/dasep-asset-auth/*）：list/resolve/submit。 */
const DASEP_ASSET_AUTH_CHANNEL = 'dasep-asset-auth'
/** dasep-meta 桥（会话/消息元数据读写，/api/dasep-meta/*）。 */
const DASEP_META_CHANNEL = 'dasep-meta'
/**
 * dasep-main-memory-govern 桥（主程序「记忆管理」设置页，/api/dasep-main-memory-govern/*）：
 * 治理 ~/.dasep/storage/MAIN.md 的 `## 自动蒸馏` 段条目（list/edit/remove/clear）+
 * 手动锁状态（lockStatus/unlock）——见 host/dasep-main-memory-govern.ts。
 */
const DASEP_MAIN_MEMORY_GOVERN_CHANNEL = 'dasep-main-memory-govern'
/**
 * dasep-skills 桥（技能安装/管理，/api/dasep-skills/*）：dasep_skill 表（~/.dasep/storage/dasep.db）
 * 的安装与列表——见 host/dasep-skill-installer.ts。
 */
const DASEP_SKILLS_CHANNEL = 'dasep-skills'
/**
 * dasep-prompts 桥（提示词创建/管理，/api/dasep-prompts/*）：dasep_prompt 表
 * （~/.dasep/storage/dasep.db）的创建/列表/删除——见 host/dasep-prompt-market.ts。
 */
const DASEP_PROMPTS_CHANNEL = 'dasep-prompts'
const DASEP_CONNECTORS_CHANNEL = 'dasep-connectors'
/** dasep-plugins 桥（插件管理，/api/dasep-plugins/*）：透传 DSH pluginManager ——
 * 安装/加载/启停/卸载全走 DSH 闭环，见 host/dasep-plugins.ts。 */
const DASEP_PLUGINS_CHANNEL = 'dasep-plugins'
/** 技能安装结果（dasep-skills/install 成功负载）。 */
export interface InstallSkillResult {
  skill: SkillRecord
  path: string
}
/** dasep-session-delete 桥（会话真删除，/api/dasep-session/*）。 */
const DASEP_SESSION_DELETE_CHANNEL = 'dasep-session'
/** dasep-message-delete 桥（会话内消息批量删除，/api/dasep-message/*）。 */
const DASEP_MESSAGE_DELETE_CHANNEL = 'dasep-message'
/**
 * dasep-task 桥（任务中心，/api/dasep-task/*）：全局后台任务台账（host 桥直读
 * ctx.jobs.list() 不传 caller = 全量）+ 单 job 输出流（非消耗式）/ 停止（owner 围栏）。
 * 线上契约见 src/services/types.ts 末段（与 host/task-center/dasep-job-bridge.ts 字符串镜像）。
 */
const DASEP_TASK_CHANNEL = 'dasep-task'
/** LLM 注册表通道（vendor packages/llm/llm，服务名 `llm`）。 */
const LLM_CHANNEL = 'llm'

/** DSH 官方 RPC 客户端面（channel=`session`）。 */
export interface DshClient {
  /** 读取模型目录：可用分组 + 全局默认选择 + 失败分组。 */
  modelCatalog(): Promise<ModelCatalog>
  /** 创建（或幂等采用）一个会话，返回 sessionId。 */
  createSession(request?: SessionCreateRequest): Promise<SessionCreateValue>
  /** 为指定会话选择模型；DSH 会在后台把该选择持久化为新全局默认。 */
  selectModel(request: SessionSelectModelRequest): Promise<SessionSelectModelValue>
  /**
   * 派生会话（`session/fork`）——「新会话中继续」的数据契约。
   *
   * 把源会话的一个**事件前缀**派生为全新会话：继承 cwd（归入同一工作空间）、
   * agentPreset、parentSession 元数据；消息由 DSH 侧 `buildForkSeed` 原样拷贝。
   *  - 省略 `atSeq` → 继承最近完成回合（会话级入口语义）；
   *  - 给定 `atSeq` → 继承到该消息为止（消息级入口语义，传所选消息的 seq）。
   *
   * 错误码（RemoteError）：`session/not-found`（源不存在）、
   * `session/fork-unavailable`（无完成回合 / atSeq 不存在）、`session/workspace-attach-failed`。
   * @param request - 源会话 + 可选精确切分点。
   * @returns 新派生会话的 sessionId。
   */
  fork(request: SessionForkRequest): Promise<SessionForkValue>
  /**
   * 列出可见会话（按活跃度排序）。
   *
   * 先走瘦身端点 `dasep-sessions/list`（`cwd` 过滤 + 只带 title/sessionListMetadata），
   * 失败回落官方 `session/list`（全量 198 KB）。`cwd` 只影响"看哪个工作空间"，
   * 不传 = 全量减去数字员工/团队会话。
   * @param opts - 可选 `cwd`（只看该工作空间）、`limit`（默认 60，服务端封顶 500）、
   *   `fresh`（绕过 host 侧 3s 复用窗口；写操作后的真值校正才传）。
   */
  listSessions(opts?: { cwd?: string; limit?: number; fresh?: boolean }): Promise<readonly SessionListItem[]>
  /**
   * 列出某个 agent（会话）当前**生效**的 slash 命令目录。
   *
   * `commands/list` 是 agent-scoped 端点：线侧 args 必须带 `agentId`
   * （= sessionId，见 vendor `interaction/commands/lib/typert.remote-client.d.ts`
   * 的 `scope: { context: 'agent', wire: 'agentId' }`）。命令是按该会话的
   * composition 解析出来的，不同会话可能不同；会话不存在报 `session/not-found`。
   * @param agentId - 会话 id（即 `sessionId`）。
   */
  listCommands(agentId: string): Promise<readonly CommandDescriptor[]>
  /**
   * 列出 dasep 命令注册表（`ctx.dasepCommands`）的命令元数据（video-hub 等模块命令）。
   * 与 vendor `commands/list` 互补：前端 `/` 面板把它合并进目录（命令功能本就由
   * dasep-input-gate 的 `/` 分发处理，这里只补 UI 展示数据）。
   */
  listDasepCommands(): Promise<readonly DasepCommandMeta[]>
  /**
   * 直接执行一个已注册 slash 命令（`commands/execute`，agent-scoped），
   * **不把命令文本发给模型**。用于 UI 控件（如权限档位切换 `/permission <preset>`）
   * 以编程方式切档。线侧 args 须带 agentId（= sessionId）。
   * @param agentId - 会话 id（即 `sessionId`）。
   * @param line - 命令行，如 `/permission danger-full-access`。
   */
  executeCommand(agentId: string, line: string): Promise<unknown>
  /**
   * 列出某个会话里**对人可调**的 Skill（即输入框打 `/` 时展示的那批，
   * 见 vendor client/ui-skill —— 它与命令共用 `/`，order 排在命令之后）。
   * @param sessionId - 会话 id。
   */
  listSkills(sessionId: string): Promise<readonly SkillEntry[]>
  /**
   * 安装一个本地技能安装包（`.zip` / `.dsh`=zip 变体）：宿主安全解压 → frontmatter 校验 →
   * 落盘用户技能根（DSH watch 自动发现）→ 写 dasep_skill 表。
   * 校验失败抛 {@link DshRpcError}，error.code 为 invalid-package / unsafe-path / zip-bomb /
   * no-skill-file / bad-frontmatter / duplicate-name / already-installed / io。
   * @param packagePath - 宿主文件系统上的安装包绝对路径（Tauri 场景）。
   * @param name - 技能名提示（zip 内无合法名称时兜底）。
   */
  installSkill(packagePath: string, name?: string, update?: boolean): Promise<InstallSkillResult>
  /**
   * 同 {@link installSkill}，但安装包经 base64 字节传输（浏览器回退场景；≤16MB）。
   */
  installSkillBytes(bytesB64: string, name?: string, update?: boolean): Promise<InstallSkillResult>
  /**
   * 技能管理列表（dasep_skill 表全量，含内置 bundled seed）——市场页「技能」tab 与
   * 「我的技能」页的 DB 驱动数据源（替代静态 mock）。
   */
  listInstalledSkills(): Promise<SkillRecord[]>
  /**
   * 技能启用开关（详情右上角 switch）：禁用后聊天 `/` 目录不出现（文件保留，可再启用）。
   */
  setSkillEnabled(name: string, enabled: boolean): Promise<SkillRecord>
  /**
   * 卸载技能 = 删除（删磁盘技能目录 + DB 记录；系统内置 bundled 拒绝卸载）。
   */
  removeSkill(name: string): Promise<boolean>
  /**
   * 读一个已安装技能的 SKILL.md 原文（dasep-skills/readSkillDoc）：按 name 查 dasep_skill
   * 的 install_path 读磁盘（不接受任意路径参数），供技能详情弹窗展示正文；
   * 无正文文件返回 markdown=''。失败抛 {@link DshRpcError}。
   * @param name - 已安装技能名（kebab-case）。
   */
  readSkillDoc(name: string): Promise<{ name: string; markdown: string }>
  /**
   * 提示词管理列表（dasep_prompt 表全量，含未来内置 bundled）——市场页「提示词」tab 的
   * DB 驱动数据源（替代静态 mock）。
   */
  listPrompts(): Promise<PromptRecord[]>
  /**
   * 创建 / 更新一条提示词模板（dasep-prompts/create）：kebab-case 名称 + 描述 + 正文入库，
   * DB 即唯一真相源（提示词无执行层，不落盘文件）。重名 / 非法名称抛 {@link DshRpcError}，
   * error.code 为 duplicate-name / invalid-name / missing-fields。
   * 详情「编辑」提交时带 update: true（同名覆盖更新，name 不可变）。
   * @param input - { name, description, content, category?, tags?, version?, scope?, state?, update? }。
   */
  createPrompt(input: { name: string; description: string; content: string; category?: string; tags?: string[]; version?: string; scope?: string; state?: string; update?: boolean }): Promise<PromptRecord>
  /**
   * 提示词启用开关（详情右上角 switch）：禁用后聊天 `/` 目录不出现（记录保留，可再启用）。
   */
  setPromptEnabled(name: string, enabled: boolean): Promise<PromptRecord>
  /**
   * 删除一条提示词（详情 ⋯ 菜单「卸载」；真删除，不可恢复）。
   */
  removePrompt(name: string): Promise<boolean>
  /**
   * 连接器类型目录（dasep_connector_profile 全量，含预置 bundled）——市场页「连接器」tab 的
   * DB 驱动数据源（替代静态 mock）。预置：mcp-memory（记忆测试，可测通连接→工具→写入→召回）。
   */
  listConnectorProfiles(): Promise<ConnectorProfile[]>
  /**
   * 用户已创建的连接器实例（dasep_connector_instance 全量）——实例状态/来源/传输形态等。
   */
  listConnectorInstances(): Promise<ConnectorInstance[]>
  /**
   * 创建连接器实例（dasep-connectors/create）：serverName（DSH MCP namespace，作用域内唯一）
   * + profileCode + transport + config{command/url…} 入库；state=enabled 时同步写入
   * profile cordis.patch.yml（HMR 生效）。失败抛 {@link DshRpcError}，error.code 为
   * invalid-server-name / duplicate-server-name / profile-not-found / missing-fields。
   * @param input - { serverName, profileCode, name, transport, config, credentialRef?, permissionPolicy?, state?, scope?, installedBy? }。
   */
  createConnectorInstance(input: { serverName: string; profileCode: string; name: string; transport: string; config: ConnectorInstanceConfig; credentialRef?: string; permissionPolicy?: string; state?: string; scope?: string; installedBy?: string }): Promise<ConnectorInstance>
  /**
   * 更新连接器实例状态（dasep-connectors/setState：created/enabled/disabled/failed）：
   * 切换 enabled 时同步 cordis.patch.yml（HMR 生效），disabled/删除摘除对应 mcp 条目。
   */
  setConnectorInstanceState(serverName: string, state: string): Promise<ConnectorInstance>
  /**
   * 删除连接器实例（dasep-connectors/remove）：同时从 cordis.patch.yml 摘除其 mcp 条目。
   */
  removeConnectorInstance(serverName: string): Promise<boolean>
  /**
   * 测试连接器连通性（dasep-connectors/test）：仅探测，不入库、不生成 patch。
   * @returns { ok, message } —— stdio 拉起进程 / http 请求端点，best-effort 探测。
   */
  testConnectorInstance(input: { transport: string; config: ConnectorInstanceConfig }): Promise<{ ok: boolean; message: string }>
  /**
   * 更新连接器实例配置（dasep-connectors/update）：serverName（定位）+ name + transport + config；
   * enabled 实例同步写入 cordis.patch.yml（HMR 生效）。
   */
  updateConnectorInstance(input: { serverName: string; name: string; transport: string; config: ConnectorInstanceConfig }): Promise<ConnectorInstance>
  /**
   * 插件管理（dasep-plugins 桥，DSH pluginManager 透传 —— 安装/加载/启停/卸载全走 DSH 闭环）。
   * 数据源见 host/dasep-plugins.ts；类型见 @dasep-ai/common 的 plugin-manager.types。
   */
  /** 列出 profile 已安装 / 安装包自带的 bundle（插件 tab 卡片数据源）。 */
  listPluginBundles(): Promise<PluginBundleInfo[]>
  /** 列出运行 profile 的插件条目（行粒度，含只读原因）。 */
  listPlugins(): Promise<PluginInfo[]>
  /** 可问询的 registry 列表（安装源探测）。 */
  pluginRegistries(): Promise<PluginRegistries>
  /** 安装前检查 spec 指向什么（名称/版本/是否 bundle）。 */
  inspectPlugin(spec: string): Promise<PluginSpecInspection>
  /** 安装插件（installBundle 已 await 到 settle；返回 requestId 供取消 + 完整日志）。 */
  installPlugin(spec: string, options?: { enabled?: boolean; registry?: string | null }): Promise<PluginInstallOutcome>
  /** 启用 / 停用一个 bundle（manifest 选中切换，HMR 生效）。 */
  setPluginBundleEnabled(name: string, enabled: boolean): Promise<PluginChangeResult>
  /** 启用 / 停用一个插件条目（entryId）。 */
  setPluginEnabled(id: string, enabled: boolean): Promise<PluginChangeResult>
  /** 卸载一个 bundle（移除依赖 + 摘除选中）。 */
  removePluginBundle(name: string): Promise<PluginChangeResult>
  /** 取消进行中的安装（too-late = 已在应用阶段）。 */
  cancelPluginInstall(requestId: string): Promise<PluginInstallCancellation>
  /**
   * 把宿主机上一个路径交给本机「文件管理器/默认应用」处理（`session/openWorkspacePath`）。   * `action: 'reveal'` 在文件管理器中显示该路径（打开所在文件夹）。
   * @param path - 宿主文件系统绝对路径。
   * @param action - 处理方式；省略 = 用默认应用打开，`reveal` = 文件管理器显示。
   * @returns 宿主确认已接管。
   */
  openWorkspacePath(path: string, action?: "reveal"): Promise<SessionOpenWorkspacePathValue>
  /**
   * 列出一层目录（不传 path 则列家目录）。
   * 需要 **browse** 后端（见 patch：只挂 directory-picker-browse）。
   */
  listDirectory(path?: string): Promise<DirectoryListing>
  /**
   * `@` 引用候选发现（vendor `api/session-controller/src/file-references.ts`，
   * Remote namespace `fileReferences`，wire 形参名是 `agentId` = sessionId）。
   *
   * query 语义由 Host 侧 provider（`dsh-file-reference-local`，工作区文件索引）定义：
   * 目录前缀（`src/`）列该目录**实时**内容；其余走工作区模糊索引。**返回已按相关度
   * 排好序**（默认上限 20 条），调用方不要再过滤 —— 前端另写一套匹配算法只会漏项。
   * @param sessionId - 目标会话（决定工作目录边界）；该会话不存在时端点报错。
   * @param query - `@` 之后（或 `@"` 之内）的路径文本，可为空串（= 列工作区根部）。
   */
  listFileReferences(sessionId: string, query: string): Promise<readonly FileReferenceCandidate[]>
  /**
   * 在某个已存在的父目录下新建一个子目录，返回新目录的绝对路径。
   * `name` 必须是单个路径段（不含分隔符、不是 `.`/`..`）；已存在报 `directory-picker/exists`。
   */
  createDirectory(path: string, name: string): Promise<string>
  /**
   * 在指定目录注册（或幂等复用）一个工作空间，返回其视图。
   * @param title - 可选的项目名。`workspace/create` 本身只收 `path`（title 默认取
   *   目录名），所以给出 title 时登记后再补一次 `workspace/rename`。
   */
  createWorkspace(path: string, title?: string): Promise<WorkspaceView>
  /**
   * 注销一个工作空间（`workspace/delete`，从 DSH 工作空间注册表删除该登记）。
   * 其下会话不受影响（会话按 cwd 归属，不再属于任何工作空间后仅从侧栏移除该空间）。
   * @param workspaceId - 要删除的工作空间 id。
   */
  deleteWorkspace(workspaceId: string): Promise<void>
  /**
   * 列出可配置的 provider 目录（`llm/listConfigurableProviders`）。
   *
   * 返回 pi-ai catalog 里的全部路由 + 用户已声明的路由，每项带 settings 地址。
   * 用途：判断某 route 是否为「已安装的 catalog 路由」——catalog 里没有的路由
   * 在 `llm-pi-ai.providers` 里**必须**显式声明 `api`，否则该插件的
   * `assertServiceable` 会拒收（见 vendor llm-pi-ai/src/config.ts）。
   * 同时也可用于给「添加模型」的供应商下拉框提供候选。
   */
  listConfigurableProviders(): Promise<readonly LlmConfigurableProvider[]>
  /** 列出**已注册成可用适配器**的 provider 路由（`llm/listProviders`）。 */
  listProviders(): Promise<readonly LlmProviderInfo[]>
  /**
   * 问一个 provider 端点它提供哪些模型（`llm/discoverModels`）。
   *
   * 这是 DSH 原生的「测试连接 / 拉取模型清单」能力：原生页的 `fetchModels` 与
   * `ModelListEditor` 的 catalogProvider 都用它。走的是**宿主进程**发起的请求，
   * 因此不受浏览器同源/CORS 限制；`apiKey` 只用于这一次探测、harness 不落库。
   *
   * `settingsNs` 决定由哪个已注册的发现适配器来答（`llm-pi-ai` 是原生那一个；
   * `dasep-models` 由我们自己的 host 插件注册，见 dasep-desktop/host/dasep-models.ts）。
   * @param settingsNs - 命名空间（该适配器族）。
   * @param request - 端点事实（按表单当前显示的内容给）。
   */
  discoverModels(settingsNs: string, request: LlmModelDiscoveryRequest): Promise<readonly LlmDiscoveredModel[]>
  /**
   * 读取设置文档：全部命名空间的（已遮罩）视图 + 当前 profile 是否可写。
   *
   * 这是 DSH「设置 → 模型」官方页面的同款入口（官方页调的是
   * `llm/listProviders` + `llm/listConfigurableProviders` + `settings/describe`）。
   * DASEP 的模型配置页只需读这一处，即可拿到 LLM 与 Embedding/Rerank 三类模型的
   * **真实存储值**。
   */
  describeSettings(): Promise<SettingsDescribeValue>
  /**
   * 合并写入某命名空间的可编辑字段（settings/update）。
   *
   * 只放行 `.volatile()` 路径（其余报 `settings/rejected`）；乐观锁不一致报
   * `settings/conflict`。写入即生效（applies=live），不需要重启。
   *
   * 注意：模型配置**不要**用它 —— 原生页一律走 {@link mutateSettings}。
   * 本方法保留给「整段字段一起换」的场景（如设置·通用里的 `defaultWorkspace`）。
   * @param ns - 命名空间（= profile patch 的插件条目 id，见 types.ts 的 SETTINGS_NS）。
   * @param patch - 合并进去的字段（对象逐层合并；数组整体替换）。
   * @param expectedRevision - describe 拿到的 revision；省略则跳过乐观锁校验。
   */
  updateSettings(
    ns: string,
    patch: Record<string, SettingsJsonValue>,
    expectedRevision?: number,
  ): Promise<SettingsNamespaceView>
  /**
   * 按路径对某命名空间的**用户段**做有序编辑（`settings/mutate`）。
   *
   * 这是 DSH 原生「设置 → 模型」页唯一的写入方式（`operations.writeSettings` →
   * `ctx.remote.settings.mutate`）。相比 `update`/`replace`：
   *  - ops 是**路径寻址**的，只碰你点名的字段，不会把「卡片看不见的字段」从部分可见的
   *    视图重建一遍（那是会删字段的）；
   *  - 解析基准是**存储中的用户段**，不是调用方上次读到的快照；
   *  - `unset` 一个对象键时，宿主会取 base 层的继承值；继承值不存在才真删。
   * @param ns - 命名空间。
   * @param ops - 有序编辑（`set` / `unset`）。
   * @param expectedRevision - 读到的 revision；不一致报 `settings/conflict`。
   *   原生页：**创建/保存**回传 revision（乐观锁），**删除**传 `undefined`（不设围栏）。
   */
  mutateSettings(
    ns: string,
    ops: readonly SettingsPathOpView[],
    expectedRevision?: number,
  ): Promise<SettingsNamespaceView>
  /**
   * 批量读取凭证引用状态（`credentials/describe`）。
   * @param refs - 引用名列表（须匹配 `^[A-Za-z_][A-Za-z0-9_]*$`，最多 64 个）。
   * @returns 每个引用名到其状态的映射；**永不包含明文**。
   */
  describeCredentials(refs: readonly string[]): Promise<Record<string, CredentialInfo>>
  /**
   * 写入一条凭证（`credentials/set`）。值只单向过线：没有任何读接口会把它取回。
   * @param ref - 引用名。
   * @param value - 非空明文。
   */
  setCredential(ref: string, value: string): Promise<void>
  /** 删除一条凭证引用（`credentials/unset`，幂等）。 */
  unsetCredential(ref: string): Promise<void>

  /**
   * 提交一条用户消息到会话（`session/prompt`，unary）。
   *
   * 返回**受理回执**（`accepted:true`）；消息是否进入流水、assistant 的逐步输出，
   * 都经 {@link follow} 订阅的实时流观察。`requestId` 由调用方铸造、用于幂等。
   */
  prompt(request: DshPromptRequest): Promise<DshPromptValue>
  /**
   * 分页读取会话历史（`session/page`，unary）。
   *
   * `throughSeq` 取 {@link follow} opening 帧的 `cursor`（含首条 log cut）；
   * 逐页向前用返回的 `beforeSeq` 前进，直到 `hasMore` 为 false。
   */
  page(request: DshPageRequest): Promise<DshPage>
  /**
   * 请求取消会话当前正在运行的工作（`session/cancel`，unary，幂等）。
   * 只受理对**该会话**当前激活尝试的取消；无正在运行的尝试也回 `accepted:true`。
   */
  cancel(request: DshCancelRequest): Promise<DshCancelValue>
  /**
   * 编辑 / 删除 / 提升打断 一条**仍处于排队中**的消息（`session/updateQueue`，unary）。
   * itemId 为 follow 流 `user/message` 事件的 id；已被 agent claim（开始执行）的消息
   * 会回 `session/queue-item-not-found`；steer 仅对 next-turn 排队项且 agent running 有效。
   */
  updateQueue(request: DshUpdateQueueRequest): Promise<DshUpdateQueueValue>
  /**
   * 读取会话投影基线（`session/projections`，unary；不激活 Agent）。
   * 会话不存在返回 `null`。
   */
  projections(request: DshProjectionsRequest): Promise<DshJsonValue | null>
  /**
   * 订阅一个会话的实时流（`session/follow`，WebSocket stream）。
   *
   * 每条流先收到恰好一个 `snapshot` 帧（历史开屏 + cursor + 投影），随后是
   * 有序持久事件（user/message、assistant/message、turn/…）与可选的 assistant
   * 流块帧。调用返回的 `close()` 结束订阅（上行半关）。
   */
  follow(
    request: DshFollowRequest,
    handlers: {
      onFrame: (frame: DshFollowFrame) => void
      onEnd?: () => void
      onError?: (error: DshStreamError) => void
    },
  ): { close(): void }
  /**
   * 订阅全局投影控制流（`session/control`，WebSocket stream）。
   *
   * 每条流先收到 `baseline` 帧，随后是各会话的 `projection` 更新帧。
   */
  control(handlers: {
    onFrame: (frame: DshJsonValue) => void
    onEnd?: () => void
    onError?: (error: DshStreamError) => void
  }): { close(): void }
  /**
   * 强制重建实时流底层连接（丢弃可能已半开的 WebSocket 并立刻重连）。
   *
   * 用途：上层在「本轮长时间无任何帧」判定链路静默时调用 —— 半开连接（休眠 / 切网 /
   * 页面冻结）的 close 事件永不到来，光靠 onclose 自动重连救不回来，只能主动重建；
   * 否则用户下一次提问仍会静默卡住。无活动流时是空操作，重建幂等。
   * 见 {@link createDshStreamClient} 的 `reconnectNow`。
   */
  reviveStreams(): void
}

/** MAIN 蒸馏段手动锁快照（host/main-memory-store.ts → MAIN.md.lock.json）。 */
export interface MainMemoryLockView {
  /** true = 蒸馏段已被人治理过，自动蒸馏不得整段替换。 */
  locked: boolean
  /** 最近一次治理操作：edit / remove / clear。 */
  op: string
  reason: string
  updatedAt: number
  /** 被手动编辑过的条目正文集合（来源标注【手动】用）。 */
  manual: string[]
}

/** MAIN 记忆条目视图（设置 · 记忆管理 列表行）。 */
export interface MainMemoryEntry {
  index: number
  text: string
  /** distill=自动蒸馏写入；manual=被人手动编辑过。 */
  source: 'distill' | 'manual'
}

/** listMainMemories / edit / remove / clear 的返回（治理后前端直接刷新）。 */
export interface MainMemoryListResult {
  /** MAIN.md 绝对路径（设置页「打开文件」用）。 */
  path: string
  exists: boolean
  entries: MainMemoryEntry[]
  lock: MainMemoryLockView
}

/** DASEP 工具 API 客户端面（channel=`dasep`）。后续新增工具方法都加在这里。 */
export interface DasepClient {
  /** 工具 API：按日期压缩 ~/.dasep/logs/<dateKey> 目录并上传 SaaS。 */
  uploadDayLogs(date: string): Promise<UploadDayLogsResult>
  /**
   * 全部**已登记**工作空间（dasep-workspaces 桥 → DSH 注册表，display order：
   * 新登记在前；带 `title` 项目名）。与旧「会话反推」不同：只 `workspace/create`
   * 创建/登记过的目录才在列。
   */
  listWorkspaces(): Promise<readonly WorkspaceView[]>
  /**
   * 读取桌面端自身偏好配置整份（dasep-config 桥 → 独立 yml，见 host/dasep-config.ts）。
   *
   * 这是「默认工作空间」等**咱们自己的设置**的真源，**不**走 DSH settings（DSH 会把
   * 用户段回写进 cordis.patch.yml，每次 dev-all 重启即丢）。文件落在
   * `~/.dasep/dasep-desktop/config.yml`，不在 DSH 管理的 profiles 目录，重启不丢。
   */
  getDesktopConfig(): Promise<Record<string, unknown>>
  /**
   * 浅合并写入桌面端自身偏好配置（顶层键整体替换 + 原子落盘），返回合并后整份。
   * @param patch - 要合并进配置的顶层键值（如 `{ defaultWorkspace: {...} }`）。
   */
  setDesktopConfig(patch: Record<string, unknown>): Promise<Record<string, unknown>>
  /**
   * 把「长会话」压缩参数补写进 DSH profile patch（`profiles/<name>/cordis.patch.yml` 里
   * 由 dev-all 托管的三条顶层 id-targeted 覆盖行）。**保存设置后立即调用**：
   * config.yml 只是设置值，DSH 真正装配的是 patch 快照，不补写就要等下次 dev-all 启动。
   * @returns `{ patchPath, changed, message }`；`patchPath=null` 表示未找到可写的 profile
   *          （message 里给出原因，UI 原样展示即可）。
   */
  syncCompaction(): Promise<{ patchPath: string | null; changed: boolean; message: string }>
  /**
   * 读个人偏好 PREFERENCE.md 原文（`~/.dasep/storage/PREFERENCE.md`；不存在返回空串）。
   * 设置页「我的偏好」的**原始文本**编辑用（不做行解析 / 截断，与喂模型的 render 语义无关）。
   */
  readPreference(): Promise<string>
  /**
   * 原样原子写个人偏好 PREFERENCE.md（同目录 tmp+rename，写坏不丢数据）。
   * @param text - 编辑后的完整原文。
   * @returns { ok, chars } —— chars 为写入的字符数。
   */
  writePreference(text: string): Promise<{ ok: boolean; chars: number }>
  /**
   * 读 MAIN.md（~/.dasep/storage/MAIN.md）`## 自动蒸馏` 段的记忆条目列表（设置 · 记忆管理）。
   * 每条带来源标注：distill=自动蒸馏写入；manual=被人手动编辑过。返回同时带手动锁状态。
   */
  listMainMemories(): Promise<MainMemoryListResult>
  /**
   * 手动新增一条 MAIN 记忆（追加到蒸馏段末尾 + 置手动锁，此后自动蒸馏不再整段替换）。
   * @param text - 条目正文（非空，≤2000 字；内部换行折叠成空格）。
   * @returns 治理后的完整列表（前端直接刷新）。
   */
  addMainMemory(text: string): Promise<MainMemoryListResult>
  /**
   * 手动改一条 MAIN 蒸馏条目（写回整段 + 置手动锁；被改条目标注【手动】，蒸馏不再整段覆盖）。
   * @param index - 条目在蒸馏段内的序号（list 返回的 index）。
   * @param text  - 新正文（非空，≤2000 字）。
   * @returns 治理后的完整列表（前端直接刷新，无需二次拉取）。
   */
  editMainMemory(index: number, text: string): Promise<MainMemoryListResult>
  /**
   * 手动删一条 MAIN 蒸馏条目（写回整段 + 置手动锁；被删条目不复活）。
   * 删空时整段一并清空。
   */
  removeMainMemory(index: number): Promise<MainMemoryListResult>
  /** 清空整个 MAIN 蒸馏段（置手动锁；蒸馏此后不整段替换直到解锁）。 */
  clearMainMemories(): Promise<MainMemoryListResult>
  /** 解锁 MAIN 蒸馏段（删锁文件；此后自动蒸馏可正常整段替换）。 */
  unlockMainMemories(): Promise<MainMemoryLockView>
  /**
   * 读**云链接状态**（有没有连上 SaaS 管控面），供顶部/侧栏那颗状态胶囊显示。
   *
   * ⚠️ 这是**跨进程只读快照**，不是真源：真源在 dasep-host 进程的登录态单例
   * （`dasep-common/src/session/cloud-link.ts#getCloudLink`）。桥侧按 TTL 判新鲜度，
   * **过期 / 文件缺失 / 坏文件一律返回 `disconnected`** —— 消费方只要看 `state`，
   * 别自己再判一遍。UI 口径：`connected` = 青色「已连云」，其余一律灰「未连云」。
   */
  getCloudLink(): Promise<CloudLinkStatus>
  /** 列出资产授权态（已连云态市场打标用；active=false 时前端不按白名单过滤）。 */
  listAssetAuth(): Promise<AssetAuthListResult>
  /** mock 裁决一条资产：approve=通过可用，reject=拒绝不可用。 */
  resolveAssetAuth(assetId: string, decision: "approve" | "reject"): Promise<AssetAuthView>
  /**
   * 在**宿主机文件管理器**里定位一个路径（侧栏工作空间「…」→「打开所在文件夹」）。
   *
   * 走 DASEP 工具 API `dasep/fs/revealPath`（host 桥 `dasep-tools` → `dasep-core/tools/reveal-path.ts`），
   * **不**走 DSH 官方 `session/openWorkspacePath`：那条链路的 Windows 实现以
   * `windowsHide: true`（`SW_HIDE`）拉起 explorer.exe，窗口被隐藏创建 ——
   * 进程起来了、还回 `{opened:true}`，屏幕上却什么都没有（用户看到的是「点了没反应」）。
   * @param path - 宿主文件系统绝对路径（目录或文件）。
   * @returns 结果结构（不抛；`ok:false` 时 `error` 有原因）。
   */
  revealPath(path: string): Promise<RevealPathResult>
  /**
   * 把前端操作 / 异常日志批量落盘（`dasep/log/write` → 工具控制器 → `ILogger` → `FileLogStore`）。
   *
   * 前端（WebView）没有文件系统、没有 `ctx`，这是**唯一**的落盘通道。见 `src/services/log.ts`。
   * @param entries - 日志条目（含 level/scope/message + op/where/fields 定位三件套）。
   * @returns 结果结构（不抛；`ok:false` 时 `error` 有原因）。
   */
  writeLog(entries: readonly DasepLogEntry[]): Promise<DasepLogWriteResult>
  /** 查询当前生效的全局日志级别（`config/app.json` 的 `logging.level`；前端日志据此过滤 debug 入队）。 */
  getLogLevel(): Promise<GetLogLevelResult>
  // ----- 会话 / 消息元数据（dasep-meta 桥 → DAO，见 host/dasep-meta.ts）-----
  /** 读一个会话元数据（改标题/置顶）；无记录返回 undefined。 */
  getSessionMeta(sessionId: string): Promise<SessionMetaRow | undefined>
  /** 改会话标题（覆盖 DSH 默认标题；null=清除自定义标题）。 */
  setSessionTitle(sessionId: string, userTitle: string | null): Promise<SessionMetaRow>
  /** 首个提问 → 自动生成 10–15 字会话标题并落库；已有标题则直接返回（cached=true，不调模型）。 */
  autoSessionTitle(sessionId: string, text: string, provider: string, model: string): Promise<{ title: string; cached: boolean }>
  /** 置顶 / 取消置顶。 */
  setSessionPinned(sessionId: string, pinned: boolean): Promise<SessionMetaRow>
  /** 会话模式（仅聊天 / 任务）：落 dasep_session_meta.chat_mode，并喂 DSH 进程内镜像。 */
  setSessionChatMode(sessionId: string, mode: SessionChatMode): Promise<SessionMetaRow>
  /** 对话级「工作空间」（CurrentWorkspace JSON 字符串；null=清除→走默认）。只影响本会话。 */
  setSessionWorkspace(sessionId: string, workspace: string | null): Promise<SessionMetaRow>
  /** 对话级「权限」（SandboxMode；null=清除→走默认）。只影响本会话。 */
  setSessionPermission(sessionId: string, permission: string | null): Promise<SessionMetaRow>
  /** 对话级「模型」（ModelSelection JSON 字符串；null=清除→走默认）。只影响本会话。 */
  setSessionModel(sessionId: string, model: string | null): Promise<SessionMetaRow>
  /**
   * 记录一条「本轮异常收尾原因」（30s 首帧超时 / 静默看门狗 / turn 报错 / 用户手动停止）。
   * 落 `dasep_session_meta.extra.abortReasons` —— 跨 origin（1420 dev / 18818 DSH / Tauri 壳）、
   * 刷新、换机都一致，不再依赖 localStorage。
   */
  recordAbortReason(
    sessionId: string,
    entry: { reason: string; turnSeq?: number; atMs: number },
  ): Promise<SessionMetaRow>
  /**
   * 声明「本轮是否引用了全域数映表单」——只写 DSH 进程内镜像（不落库）。
   *
   * 业务表四工具与 `dasep:business-forms` 提示段共用这个开关：`active=false` 时
   * assemble 会把 `dasep_table_*` 从 wire 里摘掉。必须在 `prompt()` **之前** await。
   */
  setSessionFormRef(sessionId: string, active: boolean): Promise<{ sessionId: string; active: boolean }>
  /**
   * 声明「本轮显式 `/技能` 引用」——只写 DSH 进程内镜像（不落库）。后端解析首段
   * `/<skill-id>` / slash 短名；未命中 no-op。必须在 `prompt()` **之前** await。
   */
  setSessionSkillRef(sessionId: string, text: string): Promise<{ sessionId: string; skillId: string | null }>
  /** 会话元数据列表；pinnedOnly=true 只取已置顶。 */
  listSessionMeta(opts?: { pinnedOnly?: boolean }): Promise<SessionMetaRow[]>
  /** 读一条消息元数据（标签/收藏/上下文/摘要）；无记录返回 undefined。 */
  getMessageMeta(sessionId: string, messageId: string): Promise<MessageMetaRow | undefined>
  /** 读某会话全部消息元数据。 */
  listMessageMetaBySession(sessionId: string): Promise<MessageMetaRow[]>
  /** 覆盖设置消息标签（多选）。 */
  setMessageTags(sessionId: string, messageId: string, tags: string[]): Promise<MessageMetaRow>
  /** 设置消息收藏。 */
  setMessageFavorite(sessionId: string, messageId: string, favorite: boolean): Promise<MessageMetaRow>
  /** 设置消息是否在模型上下文（link 移除/加入）。 */
  setMessageInContext(sessionId: string, messageId: string, inContext: boolean): Promise<MessageMetaRow>
  /** 设置消息点赞 / 点踩（互斥；null=取消）；落盘 liked / disliked 两列。 */
  setMessageVote(sessionId: string, messageId: string, vote: 'up' | 'down' | null): Promise<MessageMetaRow>
  /** 设置消息摘要；null=清除。 */
  setMessageSummary(sessionId: string, messageId: string, summary: string | null): Promise<MessageMetaRow>
  /** 视图隐藏（「重新生成」软替换：旧轮 user + ai 置 hidden，视图层不再渲染） */
  setMessageHidden(sessionId: string, messageId: string, hidden: boolean): Promise<MessageMetaRow>
  /** 翻译一条消息正文（借 host 的 llm 服务一次性生成，不落库）；返回译文。 */
  translateMessage(sessionId: string, messageId: string, text: string, provider: string, model: string): Promise<{ text: string }>
  /** 摘要一条消息（先读库、有则直接返回；无则调模型生成并落库到 summary 列）。 */
  summarizeMessage(sessionId: string, messageId: string, text: string, provider: string, model: string, force?: boolean): Promise<{ text: string; cached: boolean }>
  /** 删除一条消息元数据。 */
  removeMessageMeta(sessionId: string, messageId: string): Promise<void>
  /** 读取 DSH 附件内容（附件卡片预览 / 打开所在目录）。 */
  readAttachment(attachmentId: string): Promise<ReadAttachmentResult>
  /** 打开本地文件（可选定位到行）：VS Code --goto 优先，fallback 默认应用打开。 */
  openFileAtLine(path: string, line?: number): Promise<OpenFileAtLineResult>
  /** 按宿主绝对路径读任意本地文件（消息里本地图片链接 → 缩略图卡片用）。 */
  readLocalFile(path: string): Promise<ReadLocalFileResult>
  /** 按宿主绝对路径 stat 一个本地文件（不读内容，FileLink 缓存命中后复核存在性用；桌面版本地方法）。 */
  statLocalFile(path: string): Promise<StatLocalFileResult>
  /** 列一个本地目录的直接子项（目录 + 文件，带 isDir；桌面版本地方法，分屏目录浏览用）。 */
  listLocalDir(path: string): Promise<ListLocalDirResult>
  /** 删除一个会话的全部元数据（会话元数据 + 该会话全部消息元数据）；删除会话时同步清理。 */
  deleteSessionMeta(sessionId: string): Promise<void>
  /**
   * 真删除一个会话（host/dasep-session-delete.ts 编排）：DSH 停止并归档 → 删除
   * 会话磁盘文件 → 清投影缓存 → 清 DASEP 元数据。失败抛 {@link DshRpcError}。
   */
  deleteSession(sessionId: string): Promise<{ deleted: boolean }>
  /**
   * 读「已删除会话」全局墓碑（host 侧 `<dasep home>/session-tombstones.json`）。
   *
   * 真删除是绕过 DSH 直接删磁盘文件，但 `session/list` 会并入 DSH 进程内的**活会话**
   * （不看磁盘文件），于是删掉的会话在刷新后复活 —— 侧栏与工作空间搜索浮层共用本墓碑过滤。
   * 放 host 侧而不是只放 localStorage：1420 / 18818 / Tauri 壳是三个 origin，localStorage 各一份。
   */
  listDeletedSessions(): Promise<string[]>
  /** 清掉已确认不再出现在 `session/list` 里的墓碑 id（DSH 重启后僵尸消失即触发，避免永久累积）。 */
  clearDeletedSessions(ids: readonly string[]): Promise<number>
  /**
   * 会话内**批量删除消息**（host/dasep-message-delete.ts 编排）：按官方 surface
   * replace 协议把选中消息从模型上下文移除；视图移除由前端已有的 surfaceOp=replace
   * 处理自动完成。失败抛 {@link DshRpcError}（如会话未运行 / append 校验拒绝）。
   * @param sessionId - 目标会话 id（须处于运行中，删除入口只在打开的聊天页）。
   * @param messageIds - 要删除的消息 id（DASEP 视图消息的 messageId；已定稿才有效）。
   * @returns removed=实际移除条数；missing=请求但在当前 surface 找不到的 id（幂等跳过）。
   */
  removeMessages(sessionId: string, messageIds: string[]): Promise<{ removed: number; missing: string[] }>
  // ----- 任务中心（dasep-task 桥，契约见 src/services/types.ts 末段）-----
  /** 全局后台任务台账（全量 job + 孤儿投影）；`available:false` = jobs 服务未就绪。 */
  taskList(): Promise<TaskListValue>
  /** 非消耗式读一个 job 的输出环（绝对偏移，不影响模型面的消耗式游标）。 */
  taskFollow(jobId: string, from?: number): Promise<TaskFollowValue>
  /** 停止一个 job；返回值不是「已停止」，等 taskList 终态帧再更新 UI。 */
  taskKill(jobId: string, reason?: string): Promise<TaskKillValue>
  /**
   * 申请一个全局并发槽位（T5）。`state==='granted'` 可放行；`'queued'` 需轮询
   * {@link taskGateRenew} 等补位。⚠️ 闸门只对本客户端生效（RPC 层拦不到，见 gate.ts 文件头）。
   */
  taskGateAcquire(input: { sessionId: string; label?: string }): Promise<TaskGateAcquireValue>
  /** 续租（在飞每 30s 一次；不续 = 120s 后槽位被回收）**兼**排队者轮询补位。 */
  taskGateRenew(ticket: string): Promise<TaskGateRenewValue>
  /** 释放槽位（回合结束）/ 退队；`reason:'cancelled'` 表示用户主动取消排队。 */
  taskGateRelease(ticket: string, reason?: 'done' | 'cancelled'): Promise<TaskGateReleaseValue>
  /** 闸门状态（面板「排队」桶 + 开关/上限）。 */
  taskGateStatus(): Promise<TaskGateStatus>
  /**
   * 开关闸门 / 改并发上限（`limit: null` = 回到按 CPU 自动）。
   * ★ 设置页已改走**通用 config 桥**（`setDesktopConfig({ taskGate })`，见
   * `store/gateConfigStore.ts`）；本方法保留同语义入口，落盘的也是同一个 `taskGate` 键。
   */
  taskGateConfig(input: TaskGateConfigInput): Promise<TaskGateStatus>
  /**
   * T11：调整**排队位次**（`delta` 负数 = 往前，正数 = 往后；自动 clamp 到队列范围）。
   * 只换队列内部顺序 —— 在飞租约不受影响，也提不到"正在跑的会话前面"。
   */
  taskGateReorder(ticket: string, delta: number): Promise<TaskGateReorderValue>
  /** 归档一个会话（workspace 通道：会话从工作空间分组/列表消失）。 */
  /**
   * 归档一个会话（= 停止并归档，durable）。
   * @param sessionId - 目标会话 id。
   * @param opts.stopActivity - true 时同时停止该会话运行中的工作（agent turn / job /
   *   subagent / schedule），不再受 `workspace/session-active` 拒绝；省略则运行中会话会被拒。
   */
  archiveSession(sessionId: string, opts?: { stopActivity?: boolean }): Promise<void>
  /** 撤销归档（幂等）。 */
  unarchiveSession(sessionId: string): Promise<void>
  /**
   * 把沙箱档推到 Node 侧（skill-guard escalation / prompt / tool-profile 读此值）。
   * @param sessionId 有值 = 只改这个会话；省略 = 改默认档（首条提问前会话未建 / 设置页写默认）。
   */
  setSandboxMode(mode: 'read-only' | 'workspace-write' | 'danger-full-access', sessionId?: string): Promise<{ ok: boolean; mode: string }>
  /** 查询当前挂起的授权问答（只读档写/命令工具被拦后，前端轮询弹出授权条）。 */
  approvalPending(sessionId?: string): Promise<readonly ApprovalAskView[]>
  /** 回应一次授权问答：授权（true）→ 本回合写/命令放行；禁止（false）→ 本回合停止询问。 */
  /**
   * 回应授权问答。`sessionId` = 回应方所属会话（归属校验：不一致后端不消费）。
   * 单会话 UI（输入框授权条 / 工具卡按钮）**必须**带；任务中心的全局汇总入口可省。
   * `remember='session'` = 点「始终允许」：本会话内跨回合记住该类操作（仅策略询问生效，
   * 沙箱提权会被后端忽略）。省略 = 只写回合记忆（老行为）。
   */
  approvalRespond(id: string, allow: boolean, sessionId?: string, remember?: 'session'): Promise<ApprovalRespondResult>
  /** 查询业务审核单（跨天落盘；省略 sessionId = 全部待审，任务中心汇总）。 */
  approvalTicketList(sessionId?: string): Promise<ApprovalTicketListResult>
  /**
   * 查询**最近**业务审核单（全部状态，含已通过 / 已驳回 / 已过期）。
   *
   * 审批中心「我发起的 / 审批历史」两个页签的数据源 —— `approvalTicketList` 只给待审，
   * 裁决完的单据从那里就查不到了。
   */
  approvalTicketRecent(limit?: number): Promise<ApprovalTicketListResult>
  /** 裁决一张业务审核单（通过 / 驳回）。**通过时会自动执行**该单据，结果在 `effect` 里。 */
  approvalTicketRespond(taskId: string, approve: boolean, comment?: string): Promise<ApprovalTicketRespondResult>
  /**
   * 彻底删除一张业务审核单记录（审批中心行尾红色按钮）。
   * ⚠️ 只删单据，不回退已经执行的业务动作；调用方必须二次确认。
   */
  approvalTicketDelete(taskId: string): Promise<ApprovalTicketDeleteResult>
  /** 查询挂起的模型问询（QuestionOverlay 的数据源）；省略 sessionId = 全部。 */
  userQuestionPending(sessionId?: string): Promise<readonly AskRequest[]>
  /** 提交答案；answer=null 表示跳过。sessionId 省略时后端不做归属校验。 */
  userQuestionRespond(id: string, answer: AskAnswer | null, sessionId?: string): Promise<AskRespondResult>
}

/** 对外统一暴露的组合客户端：官方 RPC + DASEP 工具 API。 */
export type RpcClient = DshClient & DasepClient

/**
 * 构建 DSH 官方客户端。
 * @param rpc - 可选注入的 RPC 调用器（默认使用页面同源的标准实现）。
 * @param streams - 可选注入的实时流客户端（默认惰性建立；仅 follow/control 用到时才会真正连 WS）。
 */
export function createDshClient(
  rpc?: DshRpcCaller,
  streams: DshStreamClient = getSharedStreamClient(),
): DshClient {
  const caller = rpc ?? createDshRpc()
  // DSH Remote 端点约定：payload 必须是恰好一个 plain-object 的 args 字段，
  // args 的 key 为方法参数名（见 api/gateway 的 remoteRequest 校验）。
  return {
    modelCatalog: () => caller.call<ModelCatalog>(`${CHANNEL}/modelCatalog`, { args: {} }),
    createSession: (request = {}) => caller.call<SessionCreateValue>(`${CHANNEL}/create`, { args: { request } }),
    selectModel: (request) => caller.call<SessionSelectModelValue>(`${CHANNEL}/selectModel`, { args: { request } }),
    // 派生会话：形参名对齐 @Remote 签名 fork(request)（无 signal），gateway 按描述符校验。
    fork: (request) => caller.call<SessionForkValue>(`${CHANNEL}/fork`, { args: { request } }),
    // 会话列表：**先走瘦身端点**（`dasep-sessions/list`，cwd 过滤 + 只带两个投影键），
    // 失败（桥未装配 / 后端异常 / 老版本）再回落官方 `session/list`。
    // 回落是"绝不比现在更差"的保险：瘦身端点的行是官方行的**子集**（少 cwd 过滤之外的多余键），
    // 唯一差异是行数更少 —— 一旦它挂了，全量仍然能撑住侧栏。
    //
    // 官方 `session/list` 的形参名是 `_request`（带下划线，见 vendor typert 描述符），
    // 线格式必须写成 { _request: {} }；传 {} 会被 gateway 判为
    // `gateway/arguments-invalid: missing "_request"`。
    listSessions: async (opts?: { cwd?: string; limit?: number; fresh?: boolean }) => {
      const args: Record<string, unknown> = {}
      if (typeof opts?.cwd === 'string' && opts.cwd !== '') args.cwd = opts.cwd
      if (typeof opts?.limit === 'number') args.limit = opts.limit
      // `fresh` = 不吃 host 侧 3s 复用窗口（写操作后的真值校正）。不传 = 允许复用。
      if (opts?.fresh === true) args.fresh = true
      const startedAt = Date.now()
      try {
        const slim = await caller.call<{ items: readonly SessionListItem[] }>(
          `${DASEP_SESSIONS_CHANNEL}/list`,
          { args },
        )
        if (Array.isArray(slim.items)) {
          // 诊断口径：前端只该在"首连基线 / 手动刷新 / 写操作校正"时看到这条，
          // 切会话与轮询**不应**产生它（vendors `ClientSessions` 靠 `$events` 推增量）。
          log.info('会话列表已拉取', {
            op: 'listSessions',
            where: 'services/client.ts#listSessions',
            fields: { endpoint: 'dasep-sessions/list', rows: slim.items.length, ms: Date.now() - startedAt },
          })
          return slim.items
        }
        throw new Error('dasep-sessions/list: missing items')
      } catch (error) {
        log.warn('瘦身会话列表不可用，回落官方 session/list', {
          op: 'listSessions',
          where: 'services/client.ts#listSessions',
          fields: errorFields(error),
        })
        return caller.call<SessionListValue>(`${CHANNEL}/list`, { args: { _request: {} } }).then((value) => {
          log.info('会话列表已拉取（官方全量回落）', {
            op: 'listSessions',
            where: 'services/client.ts#listSessions',
            fields: { endpoint: 'session/list', rows: value.items.length, ms: Date.now() - startedAt },
          })
          return value.items
        })
      }
    },
    listCommands: (agentId: string) =>
      caller.call<readonly CommandDescriptor[]>(`${COMMANDS_CHANNEL}/list`, { args: { agentId } }),
    listDasepCommands: () =>
      caller.call<readonly DasepCommandMeta[]>(`${DASEP_TOOLS_CHANNEL}/commands/list`, { args: {} }),
    // 直接执行 slash 命令（不发模型）：submittedAttachments 固定空数组（见
    // vendor commands remote-client 签名 execute(agentId, line, submittedAttachments, signal?)）。
    executeCommand: (agentId: string, line: string) =>
      caller.call<unknown>(`${COMMANDS_CHANNEL}/execute`, { args: { agentId, line, submittedAttachments: [] } }),
    listSkills: (sessionId: string) =>
      caller.call<SkillListValue>(`${SKILLS_CHANNEL}/list`, {
        args: { request: { sessionId } },
      }).then((value) => value.skills),
    installSkill: (packagePath, name, update) =>
      caller.call<InstallSkillResult>(`${DASEP_SKILLS_CHANNEL}/install`, {
        args: { packagePath, ...(name === undefined || name === '' ? {} : { name }), ...(update === true ? { update: true } : {}) },
      }),
    installSkillBytes: (bytesB64, name, update) =>
      caller.call<InstallSkillResult>(`${DASEP_SKILLS_CHANNEL}/install`, {
        args: { bytesB64, ...(name === undefined || name === '' ? {} : { name }), ...(update === true ? { update: true } : {}) },
      }),
    listInstalledSkills: () => caller.call<SkillRecord[]>(`${DASEP_SKILLS_CHANNEL}/list`, { args: {} }),
    readSkillDoc: (name) => caller.call<{ name: string; markdown: string }>(`${DASEP_SKILLS_CHANNEL}/readSkillDoc`, { args: { name } }),
    setSkillEnabled: (name, enabled) => caller.call<SkillRecord>(`${DASEP_SKILLS_CHANNEL}/setEnabled`, { args: { name, enabled } }),
    removeSkill: (name) => caller.call<boolean>(`${DASEP_SKILLS_CHANNEL}/remove`, { args: { name } }),
    listPrompts: () => caller.call<PromptRecord[]>(`${DASEP_PROMPTS_CHANNEL}/list`, { args: {} }),
    createPrompt: (input) =>
      caller.call<PromptRecord>(`${DASEP_PROMPTS_CHANNEL}/create`, { args: { ...input } }),
    setPromptEnabled: (name, enabled) => caller.call<PromptRecord>(`${DASEP_PROMPTS_CHANNEL}/setEnabled`, { args: { name, enabled } }),
    removePrompt: (name) => caller.call<boolean>(`${DASEP_PROMPTS_CHANNEL}/remove`, { args: { name } }),
    listConnectorProfiles: () => caller.call<ConnectorProfile[]>(`${DASEP_CONNECTORS_CHANNEL}/listProfiles`, { args: {} }),
    listConnectorInstances: () => caller.call<ConnectorInstance[]>(`${DASEP_CONNECTORS_CHANNEL}/listInstances`, { args: {} }),
    createConnectorInstance: (input) =>
      caller.call<ConnectorInstance>(`${DASEP_CONNECTORS_CHANNEL}/create`, { args: { ...input } }),
    setConnectorInstanceState: (serverName, state) =>
      caller.call<ConnectorInstance>(`${DASEP_CONNECTORS_CHANNEL}/setState`, { args: { serverName, state } }),
    removeConnectorInstance: (serverName) =>
      caller.call<boolean>(`${DASEP_CONNECTORS_CHANNEL}/remove`, { args: { serverName } }),
    testConnectorInstance: (input) =>
      caller.call<{ ok: boolean; message: string }>(`${DASEP_CONNECTORS_CHANNEL}/test`, { args: { ...input } }),
    updateConnectorInstance: (input) =>
      caller.call<ConnectorInstance>(`${DASEP_CONNECTORS_CHANNEL}/update`, { args: { ...input } }),
    // 插件管理（dasep-plugins 桥 → DSH pluginManager 透传）
    listPluginBundles: () => caller.call<PluginBundleInfo[]>(`${DASEP_PLUGINS_CHANNEL}/listBundles`, { args: {} }),
    listPlugins: () => caller.call<PluginInfo[]>(`${DASEP_PLUGINS_CHANNEL}/listPlugins`, { args: {} }),
    pluginRegistries: () => caller.call<PluginRegistries>(`${DASEP_PLUGINS_CHANNEL}/registries`, { args: {} }),
    inspectPlugin: (spec) => caller.call<PluginSpecInspection>(`${DASEP_PLUGINS_CHANNEL}/inspect`, { args: { spec } }),
    installPlugin: (spec, options) =>
      caller.call<PluginInstallOutcome>(`${DASEP_PLUGINS_CHANNEL}/install`, {
        args: { spec, ...(options?.enabled === undefined ? {} : { enabled: options.enabled }), ...(options?.registry === undefined || options.registry === null ? {} : { registry: options.registry }) },
      }),
    setPluginBundleEnabled: (name, enabled) => caller.call<PluginChangeResult>(`${DASEP_PLUGINS_CHANNEL}/setBundleEnabled`, { args: { name, enabled } }),
    setPluginEnabled: (id, enabled) => caller.call<PluginChangeResult>(`${DASEP_PLUGINS_CHANNEL}/setPluginEnabled`, { args: { id, enabled } }),
    removePluginBundle: (name) => caller.call<PluginChangeResult>(`${DASEP_PLUGINS_CHANNEL}/remove`, { args: { name } }),
    cancelPluginInstall: (requestId) => caller.call<PluginInstallCancellation>(`${DASEP_PLUGINS_CHANNEL}/cancelInstall`, { args: { requestId } }),
    // 桌面路径动作：形参名对齐 @Remote 签名 openWorkspacePath(request, signal)，signal 省略由 gateway 补默认。
    openWorkspacePath: (path, action) =>
      caller.call<SessionOpenWorkspacePathValue>(`${CHANNEL}/openWorkspacePath`, {
        args: { request: { path, ...(action === undefined ? {} : { action }) } },
      }),
    // 目录端点参数名对齐 @Remote 签名：list(path?) / createDirectory(path, name)。
    // path 省略时序列化会丢掉该 key，等于「列家目录」（后端默认）。
    listDirectory: (path?: string) =>
      caller.call<DirectoryListing>(`${DIRECTORY_PICKER_CHANNEL}/list`, { args: { path } }),
    // `@` 引用发现：形参名对齐 @Remote 签名 list(agent, query, signal) 的**线侧**名字
    // （typert 描述符里就叫 agentId，见 api/session-controller/lib/typert.remote-client.d.ts）。
    // 宿主未装配 provider 时该端点回 gateway/service-unavailable（弹层按错误态提示）。
    listFileReferences: (sessionId: string, query: string) =>
      caller.call<readonly FileReferenceCandidate[]>(`${FILE_REFERENCES_CHANNEL}/list`, {
        args: { agentId: sessionId, query },
      }),
    createDirectory: (path: string, name: string) =>
      caller.call<string>(`${DIRECTORY_PICKER_CHANNEL}/createDirectory`, { args: { path, name } }),
    async createWorkspace(path: string, title?: string) {
      const { workspace } = await caller.call<WorkspaceCreateValue>(
        `${WORKSPACE_CHANNEL}/create`,
        { args: { request: { path } } },
      )
      log.info('工作空间已登记', {
        op: 'create-workspace',
        where: 'services/client.ts#createWorkspace',
        fields: { path, workspaceId: workspace.workspaceId, title: workspace.title, wanted: title ?? null },
      })
      const wanted = title?.trim()
      if (!wanted || wanted === workspace.title) return workspace
      try {
        const renamed = await caller.call<WorkspaceValue>(`${WORKSPACE_CHANNEL}/rename`, {
          args: { request: { workspaceId: workspace.workspaceId, title: wanted } },
        })
        return renamed.workspace
      } catch (err) {
        // 重名（workspace/name-conflict）等改名失败不该让「创建项目」整体失败：
        // 工作空间已经登记成功，退化为 DSH 给的默认标题（目录名）。
        log.warn('工作空间改名失败，回退默认标题（目录名）', {
          op: 'rename-workspace',
          where: 'services/client.ts#createWorkspace',
          fields: {
            workspaceId: workspace.workspaceId,
            wanted,
            error: err instanceof Error ? err.message : String(err),
          },
        })
        return workspace
      }
    },
    // 删除工作空间：形参名对齐 @Remote 签名 delete(request)。
    deleteWorkspace: (workspaceId) =>
      caller
        .call<WorkspaceDeleteValue>(`${WORKSPACE_CHANNEL}/delete`, {
          args: { request: { workspaceId } },
        })
        .then(() => undefined),
    // settings 通道参数名对齐 @Remote 签名：describe() / update(ns, patch, expectedRevision)
    // / mutate(ns, ops, expectedRevision)。注意**不是** `_request` 包装（对比 session/list）：
    // typert gateway 按描述符逐个校验 args 字段，包一层会被判 `unexpected "_request"`。
    // expectedRevision 缺省时不发该键（描述符里是可选参数）。
    listConfigurableProviders: () =>
      caller.call<readonly LlmConfigurableProvider[]>(`${LLM_CHANNEL}/listConfigurableProviders`, { args: {} }),
    listProviders: () =>
      caller.call<readonly LlmProviderInfo[]>(`${LLM_CHANNEL}/listProviders`, { args: {} }),
    // discoverModels(settingsNs, request, signal?) —— 请求体形参名就是 settingsNs / request。
    discoverModels: (settingsNs, request) =>
      caller.call<readonly LlmDiscoveredModel[]>(`${LLM_CHANNEL}/discoverModels`, { args: { settingsNs, request } }),
    describeSettings: () =>
      caller.call<SettingsDescribeValue>(`${SETTINGS_CHANNEL}/describe`, { args: {} }),
    updateSettings: (ns, patch, expectedRevision) =>
      caller.call<SettingsNamespaceView>(`${SETTINGS_CHANNEL}/update`, {
        args: { ns, patch, expectedRevision },
      }),
    mutateSettings: (ns, ops, expectedRevision) =>
      caller.call<SettingsNamespaceView>(`${SETTINGS_CHANNEL}/mutate`, {
        args: { ns, ops, expectedRevision },
      }),
    // credentials 通道：describe(refs) / set(ref, value) / unset(ref)。同样扁平形参名。
    describeCredentials: (refs) =>
      caller.call<Record<string, CredentialInfo>>(`${CREDENTIALS_CHANNEL}/describe`, { args: { refs: [...refs] } }),
    setCredential: (ref, value) =>
      caller.call<void>(`${CREDENTIALS_CHANNEL}/set`, { args: { ref, value } }),
    unsetCredential: (ref) =>
      caller.call<void>(`${CREDENTIALS_CHANNEL}/unset`, { args: { ref } }),

    // ---------- 聊天：unary（prompt/page/cancel/projections） ----------
    // 形参名对齐 @Remote 签名 prompt(request, signal)/page(request, signal)/
    // cancel(request)/projections(request)，signal 省略由 gateway 补默认。
    prompt: (request) => caller.call<DshPromptValue>(`${CHANNEL}/prompt`, { args: { request } }),
    page: (request) => caller.call<DshPage>(`${CHANNEL}/page`, { args: { request } }),
    cancel: (request) => caller.call<DshCancelValue>(`${CHANNEL}/cancel`, { args: { request } }),
    updateQueue: (request) =>
      caller.call<DshUpdateQueueValue>(`${CHANNEL}/updateQueue`, { args: { request } }),
    projections: (request) =>
      caller.call<DshJsonValue | null>(`${CHANNEL}/projections`, { args: { request } }),

    // ---------- 聊天：实时流（follow / control） ----------
    // follow/control 是 @Remote mode:'stream' 端点，走 /api/remote.mux 的 open
    // （endpoint 即方法名，payload = { args: {...} }）。每帧 item.value 即一帧。
    follow: (request, handlers) => {
      const handle = streams.open({
        endpoint: `${CHANNEL}/follow`,
        payload: { args: { request } },
        onItem: (value) => handlers.onFrame(value as DshFollowFrame),
        onEnd: handlers.onEnd,
        onError: handlers.onError,
      })
      return { close: () => handle.end() }
    },
    control: (handlers) => {
      const handle = streams.open({
        endpoint: `${CHANNEL}/control`,
        payload: { args: {} },
        onItem: (value) => handlers.onFrame(value as DshJsonValue),
        onEnd: handlers.onEnd,
        onError: handlers.onError,
      })
      return { close: () => handle.end() }
    },
    // 强断重连实时流（半开连接兜底；见 DshClient.reviveStreams 的说明）。
    reviveStreams: () => streams.reconnectNow(),
  }
}

/**
 * 构建 DASEP 工具 API 客户端（channel 与方法名来自 common 契约，单一事实源）。
 * @param rpc - 可选注入的 RPC 调用器（默认使用页面同源的标准实现）。
 */

// —— `dasep-config/get` 的模块级缓存（TTL + 单飞 + 写后作废） ——
//
// 为什么必须有：config 桥的消费者全是「挂载时读一次」的 hook（chatTags、会话权限默认值、
// ModelPicker 的推理档位表、员工资源根…），而 createRpcClient() 每次调用都新建实例，
// 实例级缓存拦不住「同一次页面挂载里 N 个 hook 各打一发」。App 条件渲染下每切一次菜单
// 就整组重挂，`dasep-config/get` 曾实测一次点击连发 6 条。
// 缓存放模块级（跨实例共享）：30s TTL + 并发单飞；`setDesktopConfig` 成功后立即作废，
// 所以设置页写完 config 的下一个读者拿到的是新值（其它进程直写 config.yml 的极端情况
// 由 TTL 兜底，最坏陈旧 30s —— 读侧都是展示/默认值，可接受）。
const CONFIG_CACHE_TTL_MS = 30_000;
let configCache: { value: Record<string, unknown>; at: number } | null = null;
let configInflight: Promise<Record<string, unknown>> | null = null;

export function createDasepClient(rpc?: DshRpcCaller): DasepClient {
  const caller = rpc ?? createDshRpc()
  return {
    uploadDayLogs: (date: string) =>
      caller.call<UploadDayLogsResult>(
        `${DASEP_TOOLS_CHANNEL}/${DASEP_TOOLS_METHODS.uploadDayLogs}`,
        { args: { date } },
      ),
    listWorkspaces: () =>
      caller.call<WorkspaceListValue>(
        `${DASEP_WORKSPACES_CHANNEL}/list`,
        { args: {} },
      ).then((value) => value.workspaces),
    getDesktopConfig: () => {
      if (configCache !== null && Date.now() - configCache.at < CONFIG_CACHE_TTL_MS) {
        return Promise.resolve(configCache.value);
      }
      if (configInflight !== null) return configInflight;
      const request = caller
        .call<Record<string, unknown>>(`${DASEP_CONFIG_CHANNEL}/get`, { args: {} })
        .then((value) => {
          configCache = { value, at: Date.now() };
          return value;
        })
        .finally(() => {
          if (configInflight === request) configInflight = null;
        });
      configInflight = request;
      return request;
    },
    setDesktopConfig: (patch: Record<string, unknown>) =>
      caller
        .call<Record<string, unknown>>(`${DASEP_CONFIG_CHANNEL}/set`, { args: { patch } })
        .then((value) => {
          // 写成功即作废缓存：设置页改完 config，下一个读者（含挂载中的 hook）必须拿到新值
          configCache = null;
          return value;
        }),
    // 「长会话 · 压缩参数」保存后的补写（#9）：config.yml 存的是**设置值**，DSH 真正装配的
    // 是 profile patch 里那三条顶层覆盖行（dev-all 只在启动时快照一次）。不补写 → 改完保存、
    // 重启前压缩仍按旧值跑。宿主侧只手术式改被托管的三条 id，其余行逐字保留。
    syncCompaction: () =>
      caller.call<{ patchPath: string | null; changed: boolean; message: string }>(
        `${DASEP_CONFIG_CHANNEL}/syncCompaction`,
        { args: {} },
      ),
    readPreference: () =>
      caller.call<string>(`${DASEP_CONFIG_CHANNEL}/readPreference`, { args: {} }),
    writePreference: (text: string) =>
      caller.call<{ ok: boolean; chars: number }>(`${DASEP_CONFIG_CHANNEL}/writePreference`, { args: { text } }),
    // MAIN 蒸馏段治理（设置 · 记忆管理）：list/edit/remove/clear + lock 解锁。
    listMainMemories: () =>
      caller.call<MainMemoryListResult>(`${DASEP_MAIN_MEMORY_GOVERN_CHANNEL}/list`, { args: {} }),
    addMainMemory: (text: string) =>
      caller.call<MainMemoryListResult>(`${DASEP_MAIN_MEMORY_GOVERN_CHANNEL}/add`, { args: { text } }),
    editMainMemory: (index: number, text: string) =>
      caller.call<MainMemoryListResult>(`${DASEP_MAIN_MEMORY_GOVERN_CHANNEL}/edit`, { args: { index, text } }),
    removeMainMemory: (index: number) =>
      caller.call<MainMemoryListResult>(`${DASEP_MAIN_MEMORY_GOVERN_CHANNEL}/remove`, { args: { index } }),
    clearMainMemories: () =>
      caller.call<MainMemoryListResult>(`${DASEP_MAIN_MEMORY_GOVERN_CHANNEL}/clear`, { args: {} }),
    unlockMainMemories: () =>
      caller.call<MainMemoryLockView>(`${DASEP_MAIN_MEMORY_GOVERN_CHANNEL}/unlock`, { args: {} }),
    // 云链接状态：只读快照（跨进程公告板 + TTL 保鲜），见 host/dasep-cloud.ts。
    getCloudLink: () =>
      caller.call<CloudLinkStatus>(`${DASEP_CLOUD_CHANNEL}/status`, { args: {} }),
    // 资产授权态（已连云态）：市场打标「审核中/可用」、mock 通过/拒审。
    // 见 host/dasep-asset-auth.ts 与 host/asset-auth-store.ts。
    listAssetAuth: () =>
      caller.call<AssetAuthListResult>(`${DASEP_ASSET_AUTH_CHANNEL}/list`, { args: {} }),
    resolveAssetAuth: (assetId: string, decision: "approve" | "reject") =>
      caller.call<AssetAuthView>(`${DASEP_ASSET_AUTH_CHANNEL}/resolve`, { args: { assetId, decision } }),
    revealPath: (path: string) =>
      caller.call<RevealPathResult>(
        `${DASEP_TOOLS_CHANNEL}/${DASEP_TOOLS_METHODS.revealPath}`,
        { args: { path } },
      ),
    // 前端日志落盘：args 形状对齐控制器 log/write（entries 数组）。
    writeLog: (entries: readonly DasepLogEntry[]) =>
      caller.call<DasepLogWriteResult>(
        `${DASEP_TOOLS_CHANNEL}/${DASEP_TOOLS_METHODS.writeLog}`,
        { args: { entries: [...entries] } },
      ),
    // 当前生效全局日志级别：与后端 FileLogStore 同一份 config/app.json 配置。
    getLogLevel: () =>
      caller.call<GetLogLevelResult>(
        `${DASEP_TOOLS_CHANNEL}/${DASEP_TOOLS_METHODS.getLogLevel}`,
        { args: {} },
      ),
    // 会话/消息元数据：dasep-meta 桥（method = dasep-meta/<store>/<fn>）
    getSessionMeta: (sessionId: string) =>
      caller.call<SessionMetaRow | undefined>(`${DASEP_META_CHANNEL}/sessionMeta/get`, { args: { sessionId } }),
    setSessionTitle: (sessionId: string, userTitle: string | null) =>
      caller.call<SessionMetaRow>(`${DASEP_META_CHANNEL}/sessionMeta/setTitle`, { args: { sessionId, userTitle } }),
    autoSessionTitle: (sessionId: string, text: string, provider: string, model: string) =>
      caller.call<{ title: string; cached: boolean }>(`${DASEP_META_CHANNEL}/sessionMeta/autoTitle`, { args: { sessionId, text, provider, model } }),
    setSessionPinned: (sessionId: string, pinned: boolean) =>
      caller.call<SessionMetaRow>(`${DASEP_META_CHANNEL}/sessionMeta/setPinned`, { args: { sessionId, pinned } }),
    setSessionChatMode: (sessionId: string, mode: SessionChatMode) =>
      caller.call<SessionMetaRow>(`${DASEP_META_CHANNEL}/sessionMeta/setChatMode`, { args: { sessionId, mode } }),
    setSessionWorkspace: (sessionId: string, workspace: string | null) =>
      caller.call<SessionMetaRow>(`${DASEP_META_CHANNEL}/sessionMeta/setWorkspace`, { args: { sessionId, workspace } }),
    setSessionPermission: (sessionId: string, permission: string | null) =>
      caller.call<SessionMetaRow>(`${DASEP_META_CHANNEL}/sessionMeta/setPermission`, { args: { sessionId, permission } }),
    setSessionModel: (sessionId: string, model: string | null) =>
      caller.call<SessionMetaRow>(`${DASEP_META_CHANNEL}/sessionMeta/setModel`, { args: { sessionId, model } }),
    setSessionFormRef: (sessionId: string, active: boolean) =>
      caller.call<{ sessionId: string; active: boolean }>(
        `${DASEP_META_CHANNEL}/sessionMeta/setFormRef`,
        { args: { sessionId, active } },
      ),
    setSessionSkillRef: (sessionId: string, text: string) =>
      caller.call<{ sessionId: string; skillId: string | null }>(
        `${DASEP_META_CHANNEL}/sessionMeta/setSkillRef`,
        { args: { sessionId, text } },
      ),
    listSessionMeta: (opts?: { pinnedOnly?: boolean }) =>
      caller.call<SessionMetaRow[]>(`${DASEP_META_CHANNEL}/sessionMeta/list`, { args: { pinnedOnly: !!opts?.pinnedOnly } }),
    recordAbortReason: (sessionId: string, entry: { reason: string; turnSeq?: number; atMs: number }) =>
      caller.call<SessionMetaRow>(`${DASEP_META_CHANNEL}/sessionMeta/recordAbortReason`, {
        args: { sessionId, ...entry },
      }),
    getMessageMeta: (sessionId: string, messageId: string) =>
      caller.call<MessageMetaRow | undefined>(`${DASEP_META_CHANNEL}/messageMeta/get`, { args: { sessionId, messageId } }),
    listMessageMetaBySession: (sessionId: string) =>
      caller.call<MessageMetaRow[]>(`${DASEP_META_CHANNEL}/messageMeta/listBySession`, { args: { sessionId } }),
    setMessageTags: (sessionId: string, messageId: string, tags: string[]) =>
      caller.call<MessageMetaRow>(`${DASEP_META_CHANNEL}/messageMeta/setTags`, { args: { sessionId, messageId, tags } }),
    setMessageFavorite: (sessionId: string, messageId: string, favorite: boolean) =>
      caller.call<MessageMetaRow>(`${DASEP_META_CHANNEL}/messageMeta/setFavorite`, { args: { sessionId, messageId, favorite } }),
    setMessageInContext: (sessionId: string, messageId: string, inContext: boolean) =>
      caller.call<MessageMetaRow>(`${DASEP_META_CHANNEL}/messageMeta/setInContext`, { args: { sessionId, messageId, inContext } }),
    setMessageVote: (sessionId: string, messageId: string, vote: 'up' | 'down' | null) =>
      caller.call<MessageMetaRow>(`${DASEP_META_CHANNEL}/messageMeta/setVote`, { args: { sessionId, messageId, vote } }),
    setMessageSummary: (sessionId: string, messageId: string, summary: string | null) =>
      caller.call<MessageMetaRow>(`${DASEP_META_CHANNEL}/messageMeta/setSummary`, { args: { sessionId, messageId, summary } }),
    setMessageHidden: (sessionId: string, messageId: string, hidden: boolean) =>
      caller.call<MessageMetaRow>(`${DASEP_META_CHANNEL}/messageMeta/setHidden`, { args: { sessionId, messageId, hidden } }),
    translateMessage: (sessionId: string, messageId: string, text: string, provider: string, model: string) =>
      caller.call<{ text: string }>(`${DASEP_META_CHANNEL}/messageMeta/translate`, { args: { sessionId, messageId, text, provider, model } }),
    summarizeMessage: (sessionId: string, messageId: string, text: string, provider: string, model: string, force?: boolean) =>
      caller.call<{ text: string; cached: boolean }>(`${DASEP_META_CHANNEL}/messageMeta/summarize`, { args: { sessionId, messageId, text, provider, model, force: force === true } }),
    removeMessageMeta: (sessionId: string, messageId: string) =>
      caller.call<void>(`${DASEP_META_CHANNEL}/messageMeta/remove`, { args: { sessionId, messageId } }),
    readAttachment: (attachmentId: string) =>
      caller.call<ReadAttachmentResult>(
        `${DASEP_TOOLS_CHANNEL}/${DASEP_TOOLS_METHODS.readAttachment}`,
        { args: { attachmentId } },
      ),
    openFileAtLine: (path: string, line?: number) =>
      caller.call<OpenFileAtLineResult>(
        `${DASEP_TOOLS_CHANNEL}/${DASEP_TOOLS_METHODS.openFileAtLine}`,
        { args: { path, ...(typeof line === 'number' ? { line } : {}) } },
      ),
    readLocalFile: (path: string) =>
      caller.call<ReadLocalFileResult>(
        `${DASEP_TOOLS_CHANNEL}/${DASEP_TOOLS_METHODS.readLocalFile}`,
        { args: { path } },
      ),
    statLocalFile: (path: string) =>
      caller.call<StatLocalFileResult>(
        `${DASEP_TOOLS_CHANNEL}/${DASEP_LOCAL_METHOD_STAT_LOCAL_FILE}`,
        { args: { path } },
      ),
    listLocalDir: (path: string) =>
      caller.call<ListLocalDirResult>(
        `${DASEP_TOOLS_CHANNEL}/${DASEP_LOCAL_METHOD_LIST_LOCAL_DIR}`,
        { args: { path } },
      ),
    deleteSessionMeta: async (sessionId: string) => {
      await caller.call<void>(`${DASEP_META_CHANNEL}/sessionMeta/remove`, { args: { sessionId } })
      await caller.call<void>(`${DASEP_META_CHANNEL}/messageMeta/removeBySession`, { args: { sessionId } })
    },
    /**
     * 真删除一个会话（host/dasep-session-delete.ts 编排）：
     * DSH 停止并归档 → 删除会话磁盘文件（JSONL 等）→ 清投影缓存 → 清 DASEP 元数据。
     * 失败抛 {@link DshRpcError}（如会话不存在 / 删除被拒）。
     */
    deleteSession: (sessionId: string) =>
      caller.call<{ deleted: boolean }>(`${DASEP_SESSION_DELETE_CHANNEL}/delete`, { args: { sessionId } }),
    // 全局删除墓碑（host 侧落盘，跨 origin 共享）：读 / 过期清理。两者都幂等，
    // 接口不可用时前端退化为「只靠 localStorage 墓碑」，因此这里失败不抛给调用方。
    listDeletedSessions: () =>
      caller
        .call<{ ids?: unknown }>(`${DASEP_SESSION_DELETE_CHANNEL}/listDeleted`, { args: {} })
        .then((v) => (Array.isArray(v?.ids) ? v.ids.filter((x): x is string => typeof x === 'string') : [])),
    clearDeletedSessions: (ids: readonly string[]) =>
      caller
        .call<{ removed?: unknown }>(`${DASEP_SESSION_DELETE_CHANNEL}/clearDeleted`, { args: { ids: [...ids] } })
        .then((v) => (typeof v?.removed === 'number' ? v.removed : 0)),
    removeMessages: (sessionId: string, messageIds: string[]) =>
      caller.call<{ removed: number; missing: string[] }>(`${DASEP_MESSAGE_DELETE_CHANNEL}/removeMany`, {
        args: { sessionId, messageIds: [...messageIds] },
      }),
    // ----- 任务中心（dasep-task 桥，UI 在 components/TaskCenterPanel.tsx + store/taskCenterStore.ts）-----
    /**
     * 全局后台任务台账（T2a）：host 桥直读 ctx.jobs.list()（不传 caller = 全量）+
     * T4 对账（孤儿标记）。`available:false` = jobs 服务未就绪（桥降级运行）。
     */
    taskList: () =>
      caller.call<TaskListValue>(`${DASEP_TASK_CHANNEL}/list`, { args: {} }),
    /**
     * 非消耗式读一个 job 的输出环（T2b）：从绝对偏移 `from` 起读，不影响模型面的
     * 消耗式游标（人看输出不"吃掉"模型的内容）。`lossy` = 前面有字节被保留策略裁掉。
     */
    taskFollow: (jobId: string, from?: number) =>
      caller.call<TaskFollowValue>(`${DASEP_TASK_CHANNEL}/follow`, { args: { jobId, ...(from !== undefined ? { from } : {}) } }),
    /**
     * 停止一个 job（T2b，owner 身份围栏在 host 端处理）。⚠️ 返回 `requested` /
     * `already-finished` / `gone` 都**不是**「已停止」——等下一拍 taskList 的终态再更新 UI。
     */
    taskKill: (jobId: string, reason?: string) =>
      caller.call<TaskKillValue>(`${DASEP_TASK_CHANNEL}/kill`, { args: { jobId, ...(reason ? { reason } : {}) } }),
    /**
     * 申请全局并发槽位（T5）。**幂等**：同一会话已持票时复用原票 —— 所以"回合进行中再发一条"
     * 不会重复占位（DSH 自身在会话内排队，见 useChatSession 的 mode:'queue'）。
     */
    taskGateAcquire: (input: { sessionId: string; label?: string }) =>
      caller.call<TaskGateAcquireValue>(`${DASEP_TASK_CHANNEL}/gate/acquire`, {
        args: { sessionId: input.sessionId, ...(input.label ? { label: input.label } : {}) },
      }),
    /** 续租 / 排队补位轮询（同一个后端方法：在飞=延租约并回 granted，排队中=回位次）。 */
    taskGateRenew: (ticket: string) =>
      caller.call<TaskGateRenewValue>(`${DASEP_TASK_CHANNEL}/gate/renew`, { args: { ticket } }),
    taskGateRelease: (ticket: string, reason?: 'done' | 'cancelled') =>
      caller.call<TaskGateReleaseValue>(`${DASEP_TASK_CHANNEL}/gate/release`, {
        args: { ticket, ...(reason ? { reason } : {}) },
      }),
    taskGateStatus: () => caller.call<TaskGateStatus>(`${DASEP_TASK_CHANNEL}/gate/status`, { args: {} }),
    taskGateConfig: (input: TaskGateConfigInput) =>
      caller.call<TaskGateStatus>(`${DASEP_TASK_CHANNEL}/gate/config`, {
        args: {
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
        },
      }),
    taskGateReorder: (ticket: string, delta: number) =>
      caller.call<TaskGateReorderValue>(`${DASEP_TASK_CHANNEL}/gate/reorder`, { args: { ticket, delta } }),
    archiveSession: (sessionId: string, opts?: { stopActivity?: boolean }) =>
      caller.call<void>(`${WORKSPACE_CHANNEL}/archiveSession`, {
        args: {
          request: {
            sessionId,
            ...(opts?.stopActivity ? { stopActivity: true } : {}),
          },
        },
      }),
    unarchiveSession: (sessionId: string) =>
      caller.call<void>(`${WORKSPACE_CHANNEL}/unarchiveSession`, { args: { request: { sessionId } } }),
    setSandboxMode: (mode: 'read-only' | 'workspace-write' | 'danger-full-access', sessionId?: string) =>
      caller.call<{ ok: boolean; mode: string }>(
        `${DASEP_TOOLS_CHANNEL}/${DASEP_TOOLS_METHODS.setSandboxMode}`,
        { args: { mode, ...(sessionId ? { sessionId } : {}) } },
      ),
    userQuestionPending: (sessionId?: string) =>
      caller.call<readonly AskRequest[]>(
        `${DASEP_TOOLS_CHANNEL}/${DASEP_TOOLS_METHODS.userQuestionPending}`,
        { args: { ...(sessionId ? { sessionId } : {}) } },
      ),
    userQuestionRespond: (id: string, answer: AskAnswer | null, sessionId?: string) =>
      caller.call<AskRespondResult>(
        `${DASEP_TOOLS_CHANNEL}/${DASEP_TOOLS_METHODS.userQuestionRespond}`,
        {
          args: {
            id,
            ...(answer !== null ? { answer } : { skip: true }),
            ...(sessionId === undefined || sessionId === '' ? {} : { sessionId }),
          },
        },
      ),
    approvalPending: (sessionId?: string) =>
      caller.call<readonly ApprovalAskView[]>(
        `${DASEP_TOOLS_CHANNEL}/${DASEP_TOOLS_METHODS.approvalPending}`,
        { args: { ...(sessionId ? { sessionId } : {}) } },
      ),
    approvalRespond: (id: string, allow: boolean, sessionId?: string, remember?: 'session') =>
      caller.call<ApprovalRespondResult>(
        `${DASEP_TOOLS_CHANNEL}/${DASEP_TOOLS_METHODS.approvalRespond}`,
        {
          args: {
            id,
            allow,
            ...(sessionId === undefined || sessionId === '' ? {} : { sessionId }),
            ...(remember === 'session' ? { remember } : {}),
          },
        },
      ),
    approvalTicketList: (sessionId?: string) =>
      caller.call<ApprovalTicketListResult>(
        `${DASEP_TOOLS_CHANNEL}/${DASEP_TOOLS_METHODS.approvalTicketList}`,
        { args: { ...(sessionId ? { sessionId } : {}) } },
      ),
    approvalTicketRecent: (limit?: number) =>
      caller.call<ApprovalTicketListResult>(
        `${DASEP_TOOLS_CHANNEL}/${DASEP_TOOLS_METHODS.approvalTicketRecent}`,
        { args: { ...(typeof limit === 'number' ? { limit } : {}) } },
      ),
    approvalTicketRespond: (taskId: string, approve: boolean, comment?: string) =>
      caller.call<ApprovalTicketRespondResult>(
        BUSINESS_APPROVAL_TICKET_RESPOND_METHOD,
        { args: { taskId, approve, ...(comment ? { comment } : {}) } },
      ),
    approvalTicketDelete: (taskId: string) =>
      caller.call<ApprovalTicketDeleteResult>(
        BUSINESS_APPROVAL_TICKET_DELETE_METHOD,
        { args: { taskId } },
      ),
  }
}

/**
 * 对外统一入口：官方 RPC + DASEP 工具 API 的组合客户端（共享同一调用器）。
 * @param rpc - 可选注入的 RPC 调用器（默认使用页面同源的标准实现）。
 */
export function createRpcClient(rpc?: DshRpcCaller): RpcClient {
  const caller = rpc ?? createDshRpc()
  // **必须**取共享实例：DSH 服务端对同一 peer 只允许一条 `/api/remote.mux`，
  // 第二条升级会被 `rejectRemoteStreamUpgrade` 判 409（`stream-server.ts:486`）。
  // 之前这里各建一条，表现为控制台反复 `409 → 断开 → 重连`。
  const streams = getSharedStreamClient()
  return { ...createDshClient(caller, streams), ...createDasepClient(caller) }
}
