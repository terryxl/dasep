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
// 运行时值（channel/方法名常量）走子路径 `dasep-common/dsh-tools`（纯常量文件，无 node 依赖，
// 不会把 common 顶层 index 链拖进浏览器 bundle）；类型走顶层（type-only，编译期擦除）。
import { DASEP_TOOLS_CHANNEL, DASEP_TOOLS_METHODS } from 'dasep-common/dsh-tools'
import type { UploadDayLogsResult } from 'dasep-common'
import type {
  CommandDescriptor,
  ModelCatalog,
  SessionCreateRequest,
  SessionCreateValue,
  SessionListItem,
  SessionListValue,
  SessionSelectModelRequest,
  SessionSelectModelValue,
  SkillEntry,
  SkillListValue,
} from './types.ts'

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

/** workspace/rename 返回值（只带被改的那一行）。 */
export interface WorkspaceValue {
  workspace: WorkspaceView
}

/**
 * 「最近使用过的工作空间」——由会话归属反推，而不是我们自己的选择记录。
 *
 * DSH 判定会话归属哪个工作空间的唯一依据是 `canonical(cwd) === workspace.path`
 * （vendor .../workspace/src/index.ts:844），所以「某目录下开过会话」即等价于
 * 「用过该工作空间」。`session/list` 本身按活跃度降序，按 cwd 去重后取前 N 个
 * 就是「最近使用的 N 个工作空间」。
 */
export interface RecentWorkspace {
  /** 目录绝对路径（即工作空间的 `path`）。 */
  readonly path: string
  /** 该目录下最近一次会话活动时间（epoch ms），列表即按它降序。 */
  readonly lastUsedAt: number
}

/**
 * 路径等价键：Windows 大小写不敏感，统一分隔符并去掉尾斜杠。
 * UI 侧判定「当前工作空间」与列表项是否同一目录时也应使用它。
 */
export function workspacePathKey(path: string): string {
  return path.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/** 目录条目（vendor .../host/directory-picker/src/types.ts 的 DirectoryEntry）。 */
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

/** DSH 官方控制器通道前缀（与官方客户端一致）。 */
const CHANNEL = 'session'
/** 工作空间 / 目录选择器 控制器通道（DSH @Remote 端点）。 */
const WORKSPACE_CHANNEL = 'workspace'
const DIRECTORY_PICKER_CHANNEL = 'directoryPicker'
/** 命令注册表通道（vendor packages/interaction/commands，服务名 `commands`）。 */
const COMMANDS_CHANNEL = 'commands'
/** Skill 目录通道（vendor session-controller 的 `sessionSkillCatalog` 服务，命名空间 `skills`）。 */
const SKILLS_CHANNEL = 'skills'

/** DSH 官方 RPC 客户端面（channel=`session`）。 */
export interface DshClient {
  /** 读取模型目录：可用分组 + 全局默认选择 + 失败分组。 */
  modelCatalog(): Promise<ModelCatalog>
  /** 创建（或幂等采用）一个会话，返回 sessionId。 */
  createSession(request?: SessionCreateRequest): Promise<SessionCreateValue>
  /** 为指定会话选择模型；DSH 会在后台把该选择持久化为新全局默认。 */
  selectModel(request: SessionSelectModelRequest): Promise<SessionSelectModelValue>
  /** 列出可见会话（按活跃度排序）。 */
  listSessions(): Promise<readonly SessionListItem[]>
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
   * 列出某个会话里**对人可调**的 Skill（即输入框打 `/` 时展示的那批，
   * 见 vendor client/ui-skill —— 它与命令共用 `/`，order 排在命令之后）。
   * @param sessionId - 会话 id。
   */
  listSkills(sessionId: string): Promise<readonly SkillEntry[]>
  /**
   * 最近使用过的工作空间，按最近使用倒序。
   *
   * 「使用过」= 在该目录下创建过会话（DSH 用 canonical cwd 判定归属），
   * 因此只选过、没开过会话的目录不会出现在结果里。
   * @param limit - 省略则返回全部（UI 侧用可视区高度 + 滚动呈现）。
   */
  recentWorkspaces(limit?: number): Promise<readonly RecentWorkspace[]>
  /**
   * 列出一层目录（不传 path 则列家目录）。
   * 需要 **browse** 后端（见 patch：只挂 directory-picker-browse）。
   */
  listDirectory(path?: string): Promise<DirectoryListing>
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
}

/** DASEP 工具 API 客户端面（channel=`dasep`）。后续新增工具方法都加在这里。 */
export interface DasepClient {
  /** 工具 API：按日期压缩 ~/.dasep/logs/<dateKey> 目录并上传 SaaS。 */
  uploadDayLogs(date: string): Promise<UploadDayLogsResult>
}

/** 对外统一暴露的组合客户端：官方 RPC + DASEP 工具 API。 */
export type RpcClient = DshClient & DasepClient

/**
 * 构建 DSH 官方客户端。
 * @param rpc - 可选注入的 RPC 调用器（默认使用页面同源的标准实现）。
 */
export function createDshClient(rpc?: DshRpcCaller): DshClient {
  const caller = rpc ?? createDshRpc()
  // DSH Remote 端点约定：payload 必须是恰好一个 plain-object 的 args 字段，
  // args 的 key 为方法参数名（见 api/gateway 的 remoteRequest 校验）。
  return {
    modelCatalog: () => caller.call<ModelCatalog>(`${CHANNEL}/modelCatalog`, { args: {} }),
    createSession: (request = {}) => caller.call<SessionCreateValue>(`${CHANNEL}/create`, { args: { request } }),
    selectModel: (request) => caller.call<SessionSelectModelValue>(`${CHANNEL}/selectModel`, { args: { request } }),
    // 注意：session/list 的形参名是 `_request`（带下划线，见 vendor typert 描述符），
    // 线格式必须写成 { _request: {} }；传 {} 会被 gateway 判为
    // `gateway/arguments-invalid: missing "_request"`。
    listSessions: () =>
      caller.call<SessionListValue>(`${CHANNEL}/list`, { args: { _request: {} } }).then((value) => value.items),
    listCommands: (agentId: string) =>
      caller.call<readonly CommandDescriptor[]>(`${COMMANDS_CHANNEL}/list`, { args: { agentId } }),
    listSkills: (sessionId: string) =>
      caller.call<SkillListValue>(`${SKILLS_CHANNEL}/list`, {
        args: { request: { sessionId } },
      }).then((value) => value.skills),
    // 「最近使用的工作空间」不需要新端点：session/list 已按活跃度降序，且每项带 cwd；
    // 按 cwd 去重即得（首个出现的即该目录最近一次活动）。
    async recentWorkspaces(limit?: number) {
      const { items } = await caller.call<SessionListValue>(`${CHANNEL}/list`, { args: { _request: {} } })
      const seen = new Set<string>()
      const out: RecentWorkspace[] = []
      for (const item of items) {
        const path = item.cwd?.trim()
        if (!path) continue
        const key = workspacePathKey(path)
        if (seen.has(key)) continue
        seen.add(key)
        out.push({ path, lastUsedAt: item.updatedAt })
        if (limit !== undefined && out.length >= limit) break
      }
      return out
    },
    // 目录端点参数名对齐 @Remote 签名：list(path?) / createDirectory(path, name)。
    // path 省略时序列化会丢掉该 key，等于「列家目录」（后端默认）。
    listDirectory: (path?: string) =>
      caller.call<DirectoryListing>(`${DIRECTORY_PICKER_CHANNEL}/list`, { args: { path } }),
    createDirectory: (path: string, name: string) =>
      caller.call<string>(`${DIRECTORY_PICKER_CHANNEL}/createDirectory`, { args: { path, name } }),
    async createWorkspace(path: string, title?: string) {
      const { workspace } = await caller.call<WorkspaceCreateValue>(
        `${WORKSPACE_CHANNEL}/create`,
        { args: { request: { path } } },
      )
      const wanted = title?.trim()
      if (!wanted || wanted === workspace.title) return workspace
      try {
        const renamed = await caller.call<WorkspaceValue>(`${WORKSPACE_CHANNEL}/rename`, {
          args: { request: { workspaceId: workspace.workspaceId, title: wanted } },
        })
        return renamed.workspace
      } catch {
        // 重名（workspace/name-conflict）等改名失败不该让「创建项目」整体失败：
        // 工作空间已经登记成功，退化为 DSH 给的默认标题（目录名）。
        return workspace
      }
    },
  }
}

/**
 * 构建 DASEP 工具 API 客户端（channel 与方法名来自 common 契约，单一事实源）。
 * @param rpc - 可选注入的 RPC 调用器（默认使用页面同源的标准实现）。
 */
export function createDasepClient(rpc?: DshRpcCaller): DasepClient {
  const caller = rpc ?? createDshRpc()
  return {
    uploadDayLogs: (date: string) =>
      caller.call<UploadDayLogsResult>(
        `${DASEP_TOOLS_CHANNEL}/${DASEP_TOOLS_METHODS.uploadDayLogs}`,
        { args: { date } },
      ),
  }
}

/**
 * 对外统一入口：官方 RPC + DASEP 工具 API 的组合客户端（共享同一调用器）。
 * @param rpc - 可选注入的 RPC 调用器（默认使用页面同源的标准实现）。
 */
export function createRpcClient(rpc?: DshRpcCaller): RpcClient {
  const caller = rpc ?? createDshRpc()
  return { ...createDshClient(caller), ...createDasepClient(caller) }
}
