import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'
// T1 约定（唯一真源，见文件头）：action → Agent 工具注册出口必须经
// resolveToolTimeoutMs 推导 + assertToolTimeoutMs 校验，未声明 = 5min 兜底。
import { DEFAULT_HTTP_TIMEOUT_MS, resolveToolTimeoutMs } from './tool-timeout.ts'
import type { ActionTimingSpec, RetryBudgetSpec } from './tool-timeout.ts'
// T7（幂等键约定）+ T8（工具级自动重试）：实现全在 resilience/ 子目录，此处只做装配与配置映射。
import { backoffBudgetMs, resolveRetryPolicy } from './resilience/index.ts'
import type { RetryPolicy } from './resilience/index.ts'
import { registerConnectorTools, type ConnectorAction } from './tool-bridge.ts'

export {
  DEFAULT_HTTP_TIMEOUT_MS,
  DEFAULT_TOOL_TIMEOUT_MS,
  TOOL_TIMEOUT_HEADROOM_MS,
  assertToolTimeoutMs,
  resolveRetryAwareTimeoutMs,
  resolveToolTimeoutMs,
} from './tool-timeout.ts'
export type { ActionTimingSpec, RetryBudgetSpec } from './tool-timeout.ts'
export * from './resilience/index.ts'
export * from './tool-bridge.ts'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-connector-core'

/** cordis.yml 中声明的全部配置项 */
export interface ConnectorCoreConfig {
  /** 单次请求超时（默认 30000） */
  request_timeout_ms?: number
  /** 重试次数（默认 2） */
  max_retry?: number
  /** 退避上限（默认 30000） */
  max_backoff_ms?: number
  /** 重试总时长预算（默认 180000）。防「重试风暴」：超出即放弃剩余重试 */
  retry_total_budget_ms?: number
  /** 单实例默认 QPS（默认 5） */
  per_instance_qps?: number
  /** 单实例并发上限（默认 8） */
  max_concurrency?: number
  /** 失败率熔断阈值（默认 0.5） */
  breaker_failure_ratio?: number
  /** 熔断冷却时长（默认 30000） */
  breaker_cooldown_ms?: number
  /** action → Agent 工具桥接，关闭即等于没有连接器（默认 true） */
  enable_tool_bridge?: boolean
  /** 未声明审核动作时的建议动作（默认 approve） */
  audit_action_default?: string
}

/**
 * cordis.yml 配置 → T8 重试策略（**唯一的映射点**，别在别处手拼字段名）。
 *
 * 字段名不同是刻意的：配置面用 snake_case（与 cordis.yml 一致），策略面用 camelCase
 * （与 `retry-policy.ts` / 模型层 `llm-retry` 的既有口径一致）。
 *
 * @param config - 插件配置。
 * @returns 归一化后的重试策略（非法值自动回落默认，不抛错）。
 */
export function resolveConnectorRetryPolicy(config: ConnectorCoreConfig = {}): RetryPolicy {
  return resolveRetryPolicy({
    ...(config.max_retry !== undefined ? { maxRetries: config.max_retry } : {}),
    ...(config.max_backoff_ms !== undefined ? { maxBackoffMs: config.max_backoff_ms } : {}),
    ...(config.retry_total_budget_ms !== undefined ? { totalBudgetMs: config.retry_total_budget_ms } : {}),
  })
}

/**
 * 一次算好「这个 action 的工具该声明多大 timeoutMs」——T1 与 T8 的**联合入口**。
 *
 * tool bridge 在注册出口调它，避免出现「声明了超时、也开了重试，但超时值没放大 ⇒
 * 重试永远跑不完」的静默失效（`tool-timeout.ts` 规则 5）。
 *
 * @param config - 插件配置（提供 `request_timeout_ms` / 重试参数）。
 * @param spec - 该 action 自己的超时声明。
 * @param retryEnabled - 该 action 是否真的执行重试（不重试就只按 T1 基础规则推导）。
 * @returns 可直接填进工具声明的 `timeoutMs`。
 */
export function resolveConnectorToolTimeoutMs(
  config: ConnectorCoreConfig = {},
  spec: ActionTimingSpec = {},
  retryEnabled = true,
): number {
  // action 一个超时都没声明时，把连接级的默认 HTTP 超时当作它的业务超时 ——
  // 否则会落到「无声明」分支直接吃 5min 兜底，把真实的 HTTP 预算与重试预算都盖掉。
  const effective: ActionTimingSpec = spec.timeout_ms === undefined
    && spec.tool_timeout_ms === undefined
    && config.request_timeout_ms !== undefined
    ? { ...spec, timeout_ms: config.request_timeout_ms }
    : spec
  if (!retryEnabled) return resolveToolTimeoutMs(effective)
  const policy = resolveConnectorRetryPolicy(config)
  return resolveToolTimeoutMs(effective, {
    maxRetries: policy.maxRetries,
    requestTimeoutMs: effective.timeout_ms ?? config.request_timeout_ms ?? DEFAULT_HTTP_TIMEOUT_MS,
    backoffBudgetMs: backoffBudgetMs(policy),
  })
}

/**
 * proof-of-life 连接器 action：验证「连接器 action → DSH Agent 工具」桥接已正确接线
 * （T1 超时 / T7 幂等 / T8 重试全链路）。只读、可重试；回显 echo 并附服务端时间戳。
 * 真实连接器在各自包里声明自己的 `ConnectorAction[]`，统一经 tool-bridge 注册。
 */
const PROOF_CONNECTOR_ACTIONS: ConnectorAction[] = [
  {
    name: 'dasep_connector_ping',
    description:
      'Dasep connector tool-bridge 自检工具（proof-of-life）。回显传入的 echo 文本并附带服务端时间戳，'
      + '用于验证「连接器 action → DSH Agent 工具」桥接已正确接线（T1 超时 / T7 幂等 / T8 重试链路）。'
      + '只读、可重试；无需任何外部依赖。',
    effect: 'read',
    parameters: {
      type: 'object',
      properties: { echo: { type: 'string', description: '原样回显的文本' } },
      required: ['echo'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          echo: { type: 'string' },
          at: { type: 'number', description: '服务端处理时间戳(ms)' },
        },
        required: ['ok', 'echo', 'at'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args) => {
      const echo = (args as { echo?: unknown } | null)?.echo
      return { ok: true, echo: typeof echo === 'string' ? echo : String(echo ?? ''), at: Date.now() }
    },
  },
]

export function apply(ctx: DasepContext, config: ConnectorCoreConfig = {}) {
  ctx.dasepLogger?.info('已加载')

  onStart(ctx, () => {
    // 按 plugin.zh.md §4 第 26 项实现能力；功能清单见本目录 README.md
    // 韧性机制（T1 超时约定 + T7 幂等键 + T8 自动重试）已在 resilience/ 就绪，
    // 经 tool-bridge 对每个 action 工具调 withToolResilience + resolveConnectorToolTimeoutMs。
    const policy = resolveConnectorRetryPolicy(config)
    ctx.dasepLogger?.info('韧性策略已就绪', {
      maxRetries: policy.maxRetries,
      maxBackoffMs: policy.maxBackoffMs,
      totalBudgetMs: policy.totalBudgetMs,
      toolBridge: config.enable_tool_bridge !== false,
    })

    // T13 / tool bridge（关键前置）：把连接器 action 桥接成 DSH Agent 工具。
    // 仅在 DSH 进程生效（ctx.tools 存在）；host MiniContext 无 ctx.tools → 安全 no-op。
    if (config.enable_tool_bridge !== false) {
      registerConnectorTools(ctx, PROOF_CONNECTOR_ACTIONS, config)
    }
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
