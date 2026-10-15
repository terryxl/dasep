/**
 * resilience —— T7（幂等键约定）+ T8（工具级自动重试）的对外出口。
 *
 * 架构依据：docs/dasep/concurrency-and-tasks.zh.md §4.4(a)/(b)。
 * 目录约定：四个模块各自单一职责，互不越界 ——
 *  - `error-classify.ts`：**该不该重试**（五分类矩阵，纯函数）；
 *  - `retry-policy.ts`：**等多久再试**（退避 + Retry-After + 双上限）；
 *  - `idempotency.ts`：**凭什么算同一次调用**（键推导 + 登记表，与审批统一口径）；
 *  - `tool-wrapper.ts`：**怎么装上去**（包装 `ToolDefinition.execute`）。
 *
 * 消费方式：连接器的 tool bridge 在注册出口对每个 action 工具调
 * `withToolResilience(tool, { businessIdFields, effect, … })`；工具声明的 `timeoutMs`
 * 用 `computeRetryAwareTimeoutMs` 推导，保证外层超时不小于重试总预算。
 */

export * from './error-classify.ts'
export * from './retry-policy.ts'
export * from './idempotency.ts'
export * from './tool-wrapper.ts'
