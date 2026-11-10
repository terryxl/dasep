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

/**
 * session.fork 入参（镜像 vendor session-controller/src/types.ts 的 `SessionForkRequest`）。
 *
 * 「新会话中继续」的数据契约：把源会话的**事件前缀**派生为一个新会话
 * （DSH 侧 `buildForkSeed` 拷贝 `[0, atSeq]` + 追加 `session/end-seed`；mid-turn 自动补 closers）。
 */
export interface SessionForkRequest {
  readonly sessionId: string
  /**
   * 精确**包含**切分点（事件 seq，inclusive）。
   * 省略 = 取源会话**最近完成回合**前缀（会话级「新会话中继续」语义）。
   * 给定 = 继承到该事件为止（消息级「新会话中继续」语义：传所选消息的 seq）。
   */
  readonly atSeq?: number
  /**
   * 可选**区间起点**（事件 seq，inclusive）：只继承 `[fromSeq, atSeq]` 而非前缀
   * `[0, atSeq]`（如仅「该轮提问 + 回复」）；DSH 侧会对借出事件从 0 重映射 seq。
   * 省略 = 精确前缀语义（向后兼容）。
   */
  readonly fromSeq?: number
}

/** session.fork 返回值（镜像 vendor `SessionForkValue`）。 */
export interface SessionForkValue {
  readonly sessionId: string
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

/**
 * dasep 命令注册表（`ctx.dasepCommands`，如 video-hub 三个 `/` 命令）的**元数据**。
 *
 * 与 vendor `commands/list` 的 CommandDescriptor 互补：多了中文 `label`（菜单里 `/` 后展示）、
 * 去掉了 execute（只读展示，不传给 UI）。前端 `/` 面板把它与 vendor 命令合并显示。
 */
export interface DasepCommandMeta {
  readonly name: string
  /** 中文显示名（菜单里 `/` 后面展示它；选中后仍按 name 插入输入框）。 */
  readonly label?: string
  readonly group?: string
  readonly pluginId?: string
  /** 模块展示名（装配器从 plugin.manifest.yml 的 name 动态读）；缺省 → / 菜单显示「来自自定义模块」。 */
  readonly moduleName?: string
  readonly description: string
  /** 命令的输入占位提示（`/视频下载 <视频地址 URL>` 的 `<视频地址 URL>`）。 */
  readonly placeholder?: string
  readonly mode?: 'action' | 'intercept'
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

/**
 * settings/describe 里的一个命名空间视图（镜像 vendor `SettingsNamespaceView`）。
 *
 * 命名空间 = profile patch 里的一个**插件条目 id**，其表单元数据来自该插件导出的
 * schemastery `Config`（只保留标了 `.volatile()` 的字段）。DASEP 用到两个：
 * - `llm-pi-ai`    —— LLM 的真源（`providers.<route>`，DSH 原生，聊天窗模型选择器同源）
 * - `dasep-models` —— Embedding / Rerank（dasep 自建，见 dasep-desktop/host/dasep-models.ts）
 */
export interface SettingsNamespaceView {
  /** 命名空间（= 插件条目 id）。 */
  readonly ns: string
  /** 该条目的配置是否由插件自动生成（与手工表单互斥）。 */
  readonly autoGenerate: boolean
  /** 表单 schema（schemastery 的 toJSON 投影，已按 volatile 过滤）。 */
  readonly schema: unknown
  /** 当前生效值（已 redactSecrets）。 */
  readonly value: Record<string, unknown>
  /** 基座层默认值。 */
  readonly base?: Record<string, unknown>
  /** 用户层（settings.yaml 里实际写下的那一层）。 */
  readonly user?: Record<string, unknown>
  /** 生效时机；目前恒为 `live`（改配置不需要重启）。 */
  readonly applies: string
  /** 被遮罩的密钥字段路径与是否已设置（明文永不出后端）。 */
  readonly secrets: readonly { readonly path: readonly string[]; readonly set: boolean }[]
  /** 修订号；写入时回传做乐观锁（不一致报 `settings/conflict`）。 */
  readonly revision: number
}

/** settings/describe 返回值（镜像 vendor `SettingsDescribeValue`）。 */
export interface SettingsDescribeValue {
  /** 当前 profile 是否接受表单写入。 */
  readonly writable: boolean
  /** 是否已存在 settings 文档。 */
  readonly hasDocument: boolean
  readonly namespaces: readonly SettingsNamespaceView[]
}

/** 可写入 settings 的 JSON 值。 */
export type SettingsJsonValue =
  | null
  | string
  | number
  | boolean
  | readonly SettingsJsonValue[]
  | { readonly [key: string]: SettingsJsonValue }

/** settings 命名空间名（DASEP 用到的三个，集中在此避免拼错）。 */
export const SETTINGS_NS = {
  /** LLM：DSH 原生的 pi-ai provider 档案。 */
  llm: 'llm-pi-ai',
  /** Embedding / Rerank：dasep 自建命名空间。 */
  dasepModels: 'dasep-models',
  /**
   * DSH 的**全局默认模型选择**（`{provider, model}`）。
   * 与本机 `defaultModels` 是两套东西；改了某条路由的模型清单就要顺手校对它，
   * 否则它会指向一个已经不存在的模型，`session/selectModel` 直接判 `session/model-unavailable`。
   */
  defaultModel: 'agent-default-model',
} as const

/**
 * 模型来源：`cloud` = 企业统管（云端下发，配置面只读）；`local` = 用户自配（可改可删）。
 *
 * 两类的判据不同，别混用：
 *  - Embedding / Rerank：读 `dasep-models.models[].source`（本命名空间是我们自己的 schema）；
 *  - LLM：读 `apiKeyEnv` 的 {@link isCloudManagedRef} 前缀（`llm-pi-ai` 的档案是严格 schema，
 *    塞不进自造字段，而 `apiKeyEnv` 本来就是「这条走哪套 Key」的判据）。
 */
export type ModelSource = 'cloud' | 'local'

/** `dasep-models` 命名空间里的一条登记记录（与 host/dasep-models.ts 的 Config 对齐）。 */
export interface DasepModelEntry {
  /** 能力类型。 */
  readonly kind: 'embedding' | 'rerank'
  /** 来源；旧数据没有这个字段，按 {@link ModelSource} 的默认（local）处理。 */
  readonly source?: ModelSource
  /** 展示名。 */
  readonly name: string
  /** 供应商标识。 */
  readonly provider?: string
  /** 模型 id。 */
  readonly model?: string
  /** 服务地址。 */
  readonly baseURL?: string
  /** 凭证引用名（对应 DSH 凭证库的键）。 */
  readonly apiKeyEnv?: string
  /** 向量维度（仅 embedding）。 */
  readonly dimensions?: number
}

/**
 * 云端统管 Key 的标记串前缀 —— **必须与 `dasep-common` 的 `cloudKeyMarker` 保持一致**
 * （契约源：`dasep-common/src/types/model.types.ts` 的 `MARKER_PREFIX`）。
 *
 * 前端**故意抄一份**而不 import：`dasep-common` 是 Node 侧包，只为这一个常量把它拉进浏览器
 * 产物不划算。一致性由 `.workbuddy/verify-configured-models.mjs` 对真机数据断言兜住
 * （云端写入的 `apiKeyEnv` 必须能被这里识别成 cloud）。
 */
export const CLOUD_KEY_MARKER_PREFIX = 'DASEP_CLOUD_LLM'

/** 该凭据引用名是否代表一条**云端统管**的 Key（见 {@link CLOUD_KEY_MARKER_PREFIX}）。 */
export function isCloudManagedRef(ref: string | undefined): boolean {
  return typeof ref === 'string' && ref.startsWith(`${CLOUD_KEY_MARKER_PREFIX}_`)
}

/* ────────────────────────────────────────────────────────────────────────────
 * 下面是「设置 → 模型」原生页用的那批端点对应的线侧类型。
 * 镜像来源：packages/settings/settings/src/types.ts、packages/credentials/*、packages/llm/llm。
 * ──────────────────────────────────────────────────────────────────────────── */

/**
 * settings 的一次路径寻址编辑（镜像 vendor `SettingsPathOpView`）。
 *
 * 这是 `settings/mutate` 的载荷单元，也是原生 ProviderEditor 唯一使用的写入方式：
 * `set` 在路径处写值（中间对象按需创建），`unset` 删掉该路径。
 */
export type SettingsPathOpView =
  | { readonly op: 'set'; readonly path: readonly string[]; readonly value: SettingsJsonValue }
  | { readonly op: 'unset'; readonly path: readonly string[] }

/**
 * 一条凭证引用的状态（镜像 vendor `CredentialInfo`）。
 *
 * **永不携带明文**：`credentials/describe` 只回答「配没配、能不能写、值从哪来」。
 */
export interface CredentialInfo {
  /** 该引用下已有值。 */
  readonly configured: boolean
  /** 值的来源（如 `file` 表示落在 `.credentials.yaml`）；未配置时缺省。 */
  readonly source?: string
  /** 当前部署是否允许改这条引用（只读来源遮蔽时为 false）。 */
  readonly writable: boolean
}

/** `llm/listProviders` 的一个条目（镜像 vendor `LlmProviderInfo` 的最小面）。 */
export interface LlmProviderInfo {
  /** provider 路由 id。 */
  readonly id: string
  /** 展示名。 */
  readonly name: string
  /** 该路由是否已注册成可用适配器。 */
  readonly active?: boolean
  /** 该路由的配置诊断（有助于修复；其余模型可能仍可用）。 */
  readonly error?: string
}

/**
 * 一次 provider 端点探测的入参（镜像 vendor `LlmModelDiscoveryRequest`）。
 *
 * 携带的是「用户正在编辑的草稿」而不是一个已存路由：正在添加的 provider 还没有 route 可指。
 */
export interface LlmModelDiscoveryRequest {
  /**
   * 草稿正在编辑的 route（编辑既有路由时给）。适配器已经认识它的模型时，会直接拿自带
   * 注册表回答 —— 那是更好的答案，且不花网络往返。
   */
  readonly provider?: string
  /** 要问的端点。适配器已能描述的路由可以不给。 */
  readonly baseURL?: string
  /** 端点说的线协议（草稿指定了就给）。 */
  readonly api?: string
  /** 仅用于这次探测的凭据；harness 不会存它。 */
  readonly apiKey?: string
}

/**
 * 端点自报的一个模型（镜像 vendor `LlmDiscoveredModel` 的展示面）。
 *
 * 除 id 外都可选 —— 多数供应商只报 id。
 */
export interface LlmDiscoveredModel {
  /** 端点接受的模型 id。 */
  readonly id: string
  /** 端点给了人类可读名时用它。 */
  readonly name?: string
  /** 上下文窗口（端点披露时）。 */
  readonly contextWindow?: number
  /** 最大输出 token（端点披露时）。 */
  readonly maxTokens?: number
  /** 可接受的输入类型（探测到时为 `input` 字段的值）。 */
  readonly inputModalities?: readonly string[]
}

// ---------------------------------------------------------------------------
// 任务中心（dasep-task 桥）线上契约
// ---------------------------------------------------------------------------
/**
 * 与 `host/task-center/dasep-job-bridge.ts` 的响应体**字符串镜像**（同 dasep-workspaces
 * 的 channel 常量约定：两端各自维护、改名必须同步）。消费方：store/taskCenterStore.ts。
 */

/** JobView 平铺视图（host 端 toClientJob）：owner 平铺为 ownerId。 */
export interface TaskJobView {
  readonly id: string
  readonly kind: string
  readonly label: string
  /** 拥有者会话全键（`session-<uuid>`）；无主 job（系统任务）缺省。 */
  readonly ownerId?: string
  readonly status: 'running' | 'stopping' | 'completed' | 'killed' | 'failed'
  readonly progress?: string
  readonly detail?: string
  readonly startedAt: number
  readonly finishedAt?: number
  readonly output: { readonly total: number; readonly earliest: number }
  /** T6 看门狗段位（host/task-center/watchdog.ts 的 JobWatchView）；终态 job 不带。 */
  readonly watch?: TaskWatchView
}

/**
 * 三段式看门狗的单 job 视图。
 * ⚠️ `overdue` 只是**建议**（`suggestKill`）——看门狗**从不自动杀**（长任务合法静默与真卡死
 * 外部不可区分，误杀不可逆）。
 */
export interface TaskWatchView {
  readonly level: 'ok' | 'stale' | 'overdue'
  /** 人话原因（直接显示，别自己拼）。 */
  readonly reason: string
  readonly outputIdleMs: number
  readonly progressIdleMs: number
  readonly elapsedMs: number
  readonly outputStallMs: number
  readonly progressStallMs: number
  readonly deadlineMs: number
  /** true = 阈值来自心跳声明（T14），而非全局默认。 */
  readonly declared: boolean
  readonly suggestKill: boolean
}

/** 看门狗本拍摘要（list 响应）。 */
export interface TaskWatchdogSummary {
  readonly checkedAt: number
  readonly intervalMs: number
  readonly staleCount: number
  readonly overdueCount: number
  readonly byJob: Readonly<Record<string, TaskWatchView>>
}

/**
 * T5 闸门票据（host/task-center/gate.ts 的 GateTicketView）。
 * `state`：`granted` 已持槽 | `queued` 排队中（看 `position`）| `gone` 票已失效（重启/被回收）。
 */
export interface TaskGateTicket {
  readonly ticket: string
  readonly sessionId: string
  readonly label?: string
  readonly state: 'granted' | 'queued' | 'gone'
  /** 排队位次（1 = 队首）。 */
  readonly position?: number
  readonly enqueuedAt: number
  readonly grantedAt?: number
  /** 租约到期时刻：**前端必须在此之前 renew**（默认 120s），否则槽位被回收。 */
  readonly leaseExpiresAt?: number
  /**
   * 当前并发上限。⚠️ `null` = 闸门已关闭（不限制）—— host 端内部是 `Infinity`，但 JSON
   * 序列化会把 `Infinity` 变 `null`，所以这里如实标注，别按 number 直接用。
   */
  readonly limit: number | null
}

/** T5 闸门状态（面板「排队」桶 + 开关/上限显示）。 */
export interface TaskGateStatus {
  readonly enabled: boolean
  /** 生效上限；`null` = 闸门关闭（不限制）—— JSON 里 `Infinity` 会变 `null`。 */
  readonly limit: number | null
  /** true = 上限未显式设置（按 CPU 自动）。 */
  readonly auto: boolean
  readonly defaultLimit: number
  readonly cpuCount: number
  readonly active: readonly TaskGateTicket[]
  readonly queue: readonly TaskGateTicket[]
  readonly stats: {
    readonly grantedTotal: number
    readonly queuedTotal: number
    readonly cancelledTotal: number
    readonly expiredTotal: number
  }
}

/** T4 孤儿投影条目（host/task-center/projection.ts 的 TaskProjectionEntry）。 */
export interface TaskOrphanedEntry {
  id: string
  kind: string
  label: string
  ownerId?: string
  startedAt: number
  status: TaskJobView['status'] | 'orphaned'
  lastSeenAt: number
  progress?: string
  detail?: string
  finishedAt?: number
  orphanedAt?: number
}

/**
 * T9-lite 今日 token 用量（host/task-center/usage.ts 的 UsageStatusView）。
 *
 * ★ 这是**可见指标**，不是账单也不是闸门：DASEP 不提供模型（用户自带），单价不可知，
 *   所以只计 token 数。`threshold` 超了只把 `exceeded` 翻成 true 供 UI 着色，
 *   **不会拦任何任务、不中断在飞回合**。
 */
export interface TaskUsageView {
  /** 本地日（YYYY-MM-DD）。 */
  readonly date: string
  readonly input: number
  readonly output: number
  readonly total: number
  /** 按会话分解（total 降序；面板「今日用量」展开用）。 */
  readonly bySession: readonly { readonly sessionId: string; readonly total: number }[]
  /** 日阈值（token 数）；0 = 未设（UI 不显示占比条）。 */
  readonly threshold: number
  /** `total >= threshold`（仅提示）。 */
  readonly exceeded: boolean
  /** false = 计量降级（订阅未挂上）—— UI 显示「不可用」而不是 0。 */
  readonly available: boolean
  readonly generatedAt: number
}

/** `dasep-task/list` 的响应。 */
export interface TaskListValue {
  /** jobs 服务是否就绪（false = 桥降级运行）。 */
  readonly available: boolean
  readonly jobs: readonly TaskJobView[]
  readonly orphaned: readonly TaskOrphanedEntry[]
  /** T6 看门狗本拍摘要（每个 job 的段位在 job.watch 上）。 */
  readonly watchdog: TaskWatchdogSummary
  /** T5 闸门状态。 */
  readonly gate: TaskGateStatus
  /** T9-lite 今日 token 用量（可见指标；与 jobs 服务是否就绪无关）。 */
  readonly usage: TaskUsageView
  readonly generatedAt: number
}

/** 输出环的一个 chunk（绝对偏移 + 文本；`gapBefore` = 前面有字节被保留策略裁掉）。 */
export interface TaskChunkView {
  readonly at: number
  readonly text: string
  readonly channel?: 'stdout' | 'stderr' | 'log'
  readonly gapBefore?: true
}

/** `dasep-task/follow` 的响应（非消耗式读；`gone` = job 已消失，按收尾处理）。 */
export interface TaskFollowValue {
  readonly jobId: string
  readonly gone: boolean
  readonly chunks: readonly TaskChunkView[]
  /** 下一次读取的绝对偏移（ring 的 total）。 */
  readonly next: number
  /** true = from 落在保留窗口之前，前面有字节丢失（UI 要提示「部分输出已丢弃」）。 */
  readonly lossy: boolean
  readonly status: TaskJobView['status']
  readonly settled: boolean
  readonly detail?: string
  readonly progress?: string
  readonly outputTotal?: number
  readonly outputEarliest?: number
}

/** `dasep-task/kill` 的响应。⚠️ 三种结果都**不等于**「已停止」——等 list/follow 终态帧。 */
export interface TaskKillValue {
  readonly jobId: string
  /** `requested` 已请求取消 | `already-finished` 早已终态 | `gone` 任务已不存在（幂等成功）。 */
  readonly result: 'requested' | 'already-finished' | 'gone'
}

// ---------------------------------------------------------------------------
// 任务中心（T5 并发闸门）线上契约
// ---------------------------------------------------------------------------
/**
 * `dasep-task/gate/*` 的响应。⚠️ 闸门是**产品策略**、不是 DSH 内核强制：它靠本客户端在
 * 「发送提问前过闸」生效（`/api` 的 RPC 拦截器被 api-gateway 独占，DASEP 拿不到 RPC 接缝）。
 */

/** `gate/acquire` 的响应（= TaskGateTicket；`granted` 放行，`queued` 等 renew 被补位）。 */
export type TaskGateAcquireValue = TaskGateTicket

/** `gate/renew` 的响应（在飞续租 + 排队者轮询补位，同一个方法）。 */
export type TaskGateRenewValue = TaskGateTicket

/** `gate/release` 的响应。`promoted` = 本次释放后被补位的票（诊断用）。 */
export interface TaskGateReleaseValue {
  readonly ok: boolean
  readonly promoted: string | null
}

/**
 * 闸门配置入参：`limit: null` = 回到按 CPU 自动。
 * 设置页的 `setGateConfig` 与 `dasep-task/gate/config` 共用这个形状。
 */
export interface TaskGateConfigInput {
  readonly enabled?: boolean
  readonly limit?: number | null
}

/**
 * `gate/reorder` 的响应（T11 排队排序）。
 * `moved:false` 不是错误 —— 票可能已被补位/已取消（那行已经从队列里消失），或已在边界。
 * `status` 是**变更后的完整状态**，前端直接落快照，不做乐观排序。
 */
export interface TaskGateReorderValue {
  readonly moved: boolean
  readonly status: TaskGateStatus
}

// ---------------------------------------------------------------------------
// 云链接状态（dasep-cloud 桥）
// ---------------------------------------------------------------------------
/**
 * 云链接三态。**故意抄一份**而不 import `dasep-common`（同 `MARKER_PREFIX` 的理由：
 * 那是 Node 侧包，只为几个字面量把它拉进浏览器 bundle 不划算）。
 * 契约源：`dasep-common/src/session/cloud-link.ts` 的 `CloudLinkState`，改一处必须同步另一处。
 *
 * ⚠️ 与 `NetworkStatus`（网络在线/离线）**不是一回事**：单机未配 `saas.baseUrl` 时网络照样
 * 在线，但永远「未连云」。
 */
export type CloudLinkState =
  /** 未配置管控面地址（`saas.baseUrl` 为空）：本地单机，本来就不连云。 */
  | "unconfigured"
  /** 配了地址，但登录态 / 全局 HTTP 客户端未就位 = 「该连没连」。 */
  | "disconnected"
  /** 已登录且全局 HTTP 客户端已建 = 云能力可用。 */
  | "connected"

/**
 * `/api/dasep-cloud/status` 的响应（`host/dasep-cloud.ts` 返回值的镜像）。
 *
 * 这份快照来自 **dasep-host 进程**写的公告板文件（`host/cloud-link.ts` →
 * `~/.dasep/storage/cloud-link.json`），桥只做搬运 + TTL 保鲜（过期即按未连云返回）。
 */
export interface CloudLinkStatus {
  readonly state: CloudLinkState
  /** 管控面地址（空串 = 未配置）。 */
  readonly baseUrl: string
  /** 展示用身份（已登录时才有）。 */
  readonly merchantId?: string
  readonly companyName?: string
  readonly userName?: string
  /** 云端 WebSocket 状态（可选诊断字段，宿主取不到时缺省）。 */
  readonly wsState?: string
  /** 快照采样时刻（epoch ms）；文件缺失 / 损坏时为 null。 */
  readonly at: number | null
  /** 快照年龄（ms）；文件缺失时为 null。 */
  readonly ageMs: number | null
  /**
   * 判定来源（诊断用，**UI 只认 state**）：
   * `ok` 新鲜 / `missing` 文件不存在 / `stale` 已过期（写侧可能已停）/ `invalid` 坏文件。
   */
  readonly reason: "ok" | "missing" | "stale" | "invalid"
}

/**
 * `/api/dasep-asset-auth/list` 的单条资产授权态（host/asset-auth-store.ts 返回值的镜像）。
 * 市场卡片 / 详情据此打标：granted=可用；pending=审核中；其余=不可用。
 */
export interface AssetAuthView {
  readonly assetId: string
  readonly kind: "skill" | "connector"
  readonly name: string
  /** granted=已授权可用；pending=审核中；rejected=被拒/收回。 */
  readonly state: "granted" | "pending" | "rejected"
  /** effect='deny' 的置灰。 */
  readonly denied: boolean
}

/** `/api/dasep-asset-auth/list` 的返回信封。active=false = 单机态，前端不按白名单过滤。 */
export interface AssetAuthListResult {
  readonly active: boolean
  readonly entries: readonly AssetAuthView[]
}
