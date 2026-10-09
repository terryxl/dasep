/**
 * DSH（DeepSeek Harness）RPC 数据契约 —— DASEP Desktop 消费的最小子集。
 *
 * 类型镜像自 vendor/deepseek-harness/packages/api/session-controller/src/types.ts
 * （只读参考，不 import 其前端组件；此处按需复制并保持字段名/结构一致）。
 *
 * 来源映射（可溯源）：
 * - ModelSelection / ModelCatalogModel / ModelProviderGroup / ModelCatalogFailure /
 *   ModelCatalog / SessionCreateRequest / SessionCreateValue /
 *   SessionSelectModelRequest / SessionSelectModelValue
 *   → session-controller/src/types.ts
 * - CommandDescriptor → interaction/commands/src/types.ts（`commands/list` 的元素）
 * - SkillListRequest / SkillEntry / SkillListValue
 *   → session-controller/src/types.ts（`skills/list`）
 * - RPC 线格式（client-request / server-response 信封）→ client/connection/src/client/rpc.ts
 *
 * 若上游字段变更，只需同步本文件（适配层收敛点之一）。
 */

/** 一次模型选择：provider + model（可选推理强度）。 */
export interface ModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/** 目录中一个可选模型。 */
export interface ModelCatalogModel {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly reasoning?: {
    readonly efforts: readonly { readonly id: string; readonly name: string; readonly description?: string }[]
    readonly defaultEffort?: string
  }
}

/** 一个 provider 及其成功加载的模型目录。 */
export interface ModelProviderGroup {
  readonly id: string
  readonly name: string
  readonly models: readonly ModelCatalogModel[]
}

/** 一个目录加载失败的 provider（如未配置 API Key）。 */
export interface ModelCatalogFailure {
  readonly id: string
  readonly name: string
  readonly message: string
}

/** 模型目录：默认选择 + 可用分组 + 失败分组。 */
export interface ModelCatalog {
  readonly default: ModelSelection
  /** 至少有一个可用模型的 provider 路由。 */
  readonly routableProviders: readonly string[]
  readonly groups: readonly ModelProviderGroup[]
  readonly failures: readonly ModelCatalogFailure[]
}

/** session.create 入参（全部可选）。 */
export interface SessionCreateRequest {
  readonly workspaceId?: string
  readonly cwd?: string
  readonly sessionId?: string
  readonly agentPreset?: string
}

/** session.create 返回值。 */
export interface SessionCreateValue {
  readonly sessionId: string
  readonly agentPreset?: string
}

/** session.selectModel 入参：必须携带 sessionId。 */
export interface SessionSelectModelRequest extends ModelSelection {
  readonly sessionId: string
}

/** session.selectModel 返回值。 */
export interface SessionSelectModelValue {
  readonly selected: ModelSelection
}

/** 会话列表条目（session.list 的 items 元素；= DSH `SessionSummary` 的消费子集）。 */
export interface SessionListItem {
  readonly sessionId: string
  /** 最近活动时间（epoch ms）——列表本身即按它降序。 */
  readonly updatedAt: number
  /**
   * 会话的工作目录。DSH 判定「会话属于哪个工作空间」的唯一依据是
   * `canonical(cwd) === workspace.path`（vendor workspace/src/index.ts:844），
   * 因此按 cwd 分组即等于「按工作空间分组」。
   */
  readonly cwd?: string
  /** 尚未产生任何轮的空白会话。 */
  readonly blank: boolean
  readonly running: boolean
}

/** session.list 返回值（vendor 侧为 `SessionListValue`）。 */
export interface SessionListValue {
  readonly items: readonly SessionListItem[]
}

/**
 * 一条 slash 命令的描述（`commands/list` 的元素）。
 *
 * 类型镜像 vendor/deepseek-harness/packages/interaction/commands/src/types.ts
 * 的 `CommandDescriptor`（线侧 schema 见同包 `lib/typert.remote-client.js`）。
 */
export interface CommandDescriptor {
  /** 稳定的插件侧身份（如 `@deepseek-ai/dsh-plan-mode`）；仅少数首方命令有。 */
  readonly definitionId?: string
  /** 小写命令名，**不含**前导斜杠。 */
  readonly name: string
  /** 供发现界面用的一句话说明。 */
  readonly description: string
  /** 该命令接受自由输入时的占位提示。 */
  readonly input?: {
    /** 输入占位文案。 */
    readonly hint: string
    /** 是否允许随命令一起提交附件；缺省 = 不允许。 */
    readonly attachments?: boolean
  }
}

/** `skills/list` 入参（vendor 侧为 `SkillListRequest`）。 */
export interface SkillListRequest {
  readonly sessionId: string
}

/** 一条对人生效的 Skill（`skills/list` 的元素 = DSH `SkillEntry`）。 */
export interface SkillEntry {
  /** 有文件系统来源时的 SKILL.md 绝对路径。 */
  readonly path?: string
  /** kebab-case 标识，即 `/name` 里的 name。 */
  readonly name: string
  /** 一句话路由说明。 */
  readonly description: string
  /** 额外的路由指引。 */
  readonly whenToUse?: string
  /** 是否同时向模型播报（false = 仅人工可调）。 */
  readonly modelInvocable: boolean
}

/** `skills/list` 返回值。 */
export interface SkillListValue {
  readonly skills: readonly SkillEntry[]
}
