/**
 * tool-bridge —— 「连接器 action → DSH Agent 工具」的唯一桥接出口（T1/T7/T8 在此落地）。
 *
 * ## 职责
 *
 * 连接器的「action」是业务侧声明（名字 / 描述 / 输入 schema / 输出声明 / 副作用口径 /
 * 超时 / 重试）；本模块把它**组装成 DSH `ToolDefinition`** 并交给 `ctx.tools.register`：
 *  - `timeoutMs` 由 {@link resolveConnectorToolTimeoutMs} 推导 + {@link assertToolTimeoutMs}
 *    强制校验（T1：凡注册 Tool 必带超时，开了重试还要容得下重试预算）；
 *  - `execute` 经 {@link withToolResilience} 包装（T7 幂等键 + T8 自动重试）；
 *  - 输入 `parameters` / 输出 `output` 走结构化 JSON Schema（见 {@link JsonSchemaNode}）。
 *
 * ## 为什么是「唯一地点」
 *
 * docs/dasep/concurrency-and-tasks.zh.md §4.4(a)/(b) 明确：所有经本包桥接成 Agent 工具的
 * action 一律走这里，禁止绕过 `resolveToolTimeoutMs` / `withToolResilience`。任何新连接器
 * 想暴露成工具，只管声明 `ConnectorAction`，注册出口统一在本模块 —— 这样 T1/T7/T8 的
 * 强制闸门只有一处，改一处即覆盖全部连接器。
 *
 * ## 不引 vendor 类型
 *
 * 与 `DasepContext` / `tool-wrapper` 同款惯例：本模块**不 import 任何 `@deepseek-ai` 运行时包**。
 * `ToolDefinition` / `ToolRunContext` 用结构化最小声明（`ConnectorToolDefinition` /
 * `ToolExecLike`），运行时靠 `ctx.tools.register` 接受。DSH 的 `ToolRunContext` 满足
 * `ToolExecLike`（`signal` / `callId` / `agent`），故 `withToolResilience` 能直接拿到 `callId`
 * 做幂等键成分。
 *
 * ## 双进程守卫
 *
 * connector-core 既挂在 host 的 `dasep.patch.yml`（MiniContext，**无 `ctx.tools`**），也经薄桥
 * `dasep-connector-bridge.ts` 挂进 DSH profile。本模块的 `registerConnectorTools` 在
 * `ctx.tools` 不存在时**安全 no-op**（仅日志），只在 DSH 进程真正注册工具。
 */

import type { DasepContext } from '@dasep-ai/common'
import type { ConnectorCoreConfig } from './index.ts'
import { resolveConnectorLogger } from './log.ts'
// T1 超时：推导 + 校验（断言闸门放在注册出口）。
import { DEFAULT_HTTP_TIMEOUT_MS, assertToolTimeoutMs } from './tool-timeout.ts'
import type { ActionTimingSpec, RetryBudgetSpec } from './tool-timeout.ts'
// 注：resolveConnectorToolTimeoutMs / resolveConnectorRetryPolicy 定义在 index.ts（组合 tool-timeout + resilience），
// 从 './index.ts' 取；二者都是函数声明（模块求值初期即绑定），与下行 `export * from './tool-bridge.ts'`
// 的循环不产生运行时 TDZ（本模块仅在函数体内引用它们）。
import { resolveConnectorToolTimeoutMs, resolveConnectorRetryPolicy } from './index.ts'
// T7（幂等键）+ T8（自动重试）：包装 execute。
import {
  withToolResilience,
  backoffBudgetMs,
  type ResiliableTool,
  type ToolExecLike,
  type EffectKind,
} from './resilience/index.ts'

/** 结构化最小 JSON Schema 节点（不引 vendor；按需填字段，运行时交给 DSH 的 schema 校验）。 */
export interface JsonSchemaNode {
  type?: string
  title?: string
  description?: string
  properties?: Record<string, JsonSchemaNode>
  required?: string[]
  items?: JsonSchemaNode
  additionalProperties?: boolean | JsonSchemaNode
  enum?: unknown[]
  default?: unknown
  [key: string]: unknown
}

/** 输出声明（DSH `ToolDefinition.output` 强制要求）：schema + render（值 → 模型可见内容块）。 */
export interface ConnectorOutputDefinition {
  /** 对每次成功返回值的 JSON Schema 校验。 */
  schema: JsonSchemaNode
  /** 纯函数：校验后的 (args, value) → 模型可见内容块。返回结构化数组即可（DSH 接受 text 块）。 */
  render(args: unknown, value: unknown): unknown[]
}

/** 连接器 action 定义（业务侧声明 + T1/T7/T8 口径）。 */
export interface ConnectorAction {
  /** 工具名（模型调用名，全 profile 唯一）。 */
  name: string
  /** 模型可见描述（what / when / 参数含义）。 */
  description: string
  /** 输入 JSON Schema（缺省 = 任意对象，additionalProperties: true）。 */
  parameters?: JsonSchemaNode
  /**
   * 输出声明（缺省用 {@link passthroughOutput}：把值 JSON 文本化）。
   * 建议连接器显式声明，让模型拿到结构化结果而非裸字符串。
   */
  output?: ConnectorOutputDefinition
  /** 副作用声明（T7/T8 判定是否可重试）：'read' | 'write' | 'auto'(默认)。 */
  effect?: EffectKind
  /** 业务单号字段名（幂等键第一优先级，见 `deriveIdempotencyKey`）。 */
  businessIdFields?: readonly string[]
  /** 超时 / 心跳声明（T1）。 */
  timing?: ActionTimingSpec
  /** 关闭本 action 重试（仍做幂等键推导）；用于「已知不幂等」的动作。 */
  disableRetry?: boolean
  /** 并发安全分类器（vendor `isConcurrencySafe` 同语义；返回 true 视为无副作用）。 */
  isConcurrencySafe?: (args: unknown) => boolean
  /**
   * ★ **每轮准入谓词**（2026-11-13 用户铁律：「技能/引用类工具严禁默认上 wire」）。
   *
   * 透传给 DSH `ctx.tools.register(def, { when })` —— resolve 阶段每轮实时调用，
   * 返回 false 则本回合模型不可见（不进 wire）。引用类工具（如业务表四工具）必须挂：
   * 本轮未引用对应来源（全域数映表单 `<mcp>` 块）时一律 false。
   * 缺省 = 不传 when（始终 admitted）——仅限真正的平台常驻工具。
   */
  when?: (context: { agent?: unknown }) => boolean
  /** 真实执行体（args 已按 `parameters` 解析；exec 含 `callId` / `signal` / `agent`）。 */
  execute(args: unknown, exec: ToolExecLike): Promise<unknown>
}

/** 结构化 DSH 工具注册表（ctx.tools 的最小面）。 */
interface ConnectorToolRegistry {
  register(tool: ConnectorToolDefinition, options?: { when?: (context: { agent?: unknown }) => boolean }): void
}

/** 结构化 ToolDefinition（DSH 接收的最小面，不引 vendor 类型）。 */
export interface ConnectorToolDefinition {
  name: string
  description: string
  parameters: JsonSchemaNode
  output: ConnectorOutputDefinition
  execute(args: unknown, exec: ToolExecLike): Promise<unknown>
  timeoutMs?: number
  isConcurrencySafe?: (args: unknown) => boolean
}

/** 默认输出：把任意值 JSON 文本化（proof-of-life / 未声明 `output` 的 action 兜底）。 */
function passthroughOutput(): ConnectorOutputDefinition {
  return {
    schema: { type: 'object', additionalProperties: true },
    // DSH 文本块的标准形态：{ type: 'text', text }。
    render: (_args, value) => [
      { type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) },
    ],
  }
}

/**
 * 把一组连接器 action 桥接注册为 DSH Agent 工具（T1/T7/T8 在此落地）。
 *
 * @param ctx - DSH/cordis 上下文（host MiniContext 无 `ctx.tools` → 安全 no-op）。
 * @param actions - 连接器 action 列表。
 * @param config - connector-core 配置（超时 / 重试预算来源）。
 */
export function registerConnectorTools(
  ctx: DasepContext,
  actions: readonly ConnectorAction[],
  config: ConnectorCoreConfig = {},
): void {
  const registry = (ctx as unknown as { tools?: ConnectorToolRegistry }).tools
  if (registry === undefined || typeof registry.register !== 'function') {
    // host MiniContext（dasep.patch.yml）无 ctx.tools：桥不生效，但不报错 —— 工具注册只在 DSH 发生。
    resolveConnectorLogger(ctx).info('tool bridge: ctx.tools 不可用（非 DSH 进程），跳过工具注册', {
      where: 'dasep-connector-core/tool-bridge',
      actionCount: actions.length,
    })
    return
  }

  const policy = resolveConnectorRetryPolicy(config)

  let registered = 0
  for (const action of actions) {
    const retryEnabled = action.disableRetry !== true && policy.maxRetries > 0
    // 单次尝试的 HTTP/动作超时：必须与 resolveConnectorToolTimeoutMs 内部推导保持一致
    // （action.timing.timeout_ms 优先于 config.request_timeout_ms），否则 T1 断言闸门会因两边
    // 口径不一致而误报 timeoutMs 容不下重试预算。见 resolveConnectorToolTimeoutMs 的 effective 推导。
    const perAttemptTimeoutMs =
      action.timing?.timeout_ms ?? action.timing?.tool_timeout_ms ?? config.request_timeout_ms ?? DEFAULT_HTTP_TIMEOUT_MS
    const retryBudget: RetryBudgetSpec = {
      maxRetries: policy.maxRetries,
      requestTimeoutMs: perAttemptTimeoutMs,
      backoffBudgetMs: backoffBudgetMs(policy),
    }
    // T1：推导出 timeoutMs（开了重试就按「容得下全部尝试 + 退避」放大）。
    const timeoutMs = resolveConnectorToolTimeoutMs(config, action.timing ?? {}, retryEnabled)
    // T1 强制闸门：注册期校验 timeoutMs 有效、且（开了重试时）容得下重试预算。
    assertToolTimeoutMs(action.name, timeoutMs, retryEnabled ? retryBudget : undefined)

    // T7 + T8：包装 execute（幂等键推导/登记 + 瞬态/限流自动重试）。
    const resilient = withToolResilience(
      {
        name: action.name,
        execute: action.execute,
        ...(action.isConcurrencySafe !== undefined ? { isConcurrencySafe: action.isConcurrencySafe } : {}),
      } satisfies ResiliableTool,
      {
        policy,
        effect: action.effect ?? 'auto',
        ...(action.businessIdFields !== undefined ? { businessIdFields: action.businessIdFields } : {}),
      },
    )

    const def: ConnectorToolDefinition = {
      name: action.name,
      description: action.description,
      parameters: action.parameters ?? { type: 'object', additionalProperties: true },
      output: action.output ?? passthroughOutput(),
      execute: resilient.execute,
      timeoutMs,
      ...(action.isConcurrencySafe !== undefined ? { isConcurrencySafe: action.isConcurrencySafe } : {}),
    }
    // 结构化转接：DSH 运行时接受此形状（name/description/parameters/output/execute/timeoutMs）。
    // action.when 存在 ⇒ 透传 `{ when }`（DSH resolve 每轮实时准入；2026-11-13 用户铁律）。
    registry.register(
      def as unknown as ConnectorToolDefinition,
      action.when !== undefined ? { when: action.when } : undefined,
    )
    registered += 1
  }

  resolveConnectorLogger(ctx).info('tool bridge: 已注册连接器工具', {
    where: 'dasep-connector-core/tool-bridge',
    registered,
    total: actions.length,
    retryEnabled: policy.maxRetries > 0,
  })
}
