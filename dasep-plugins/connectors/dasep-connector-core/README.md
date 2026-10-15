# dasep-connector-core

> **连接器公共引擎 ★**
>
> - 职责分层：L5 连接器　目录 `dasep-plugins/connectors/`
> - 架构依据：[plugin.zh.md](../../../docs/dasep/plugin.zh.md) §2.6 第 26 行、§4 第 26 项、§6 依赖图

## 职责

所有连接器的唯一公共机制层，也是"action 变成 Agent 工具"的唯一地点

## 功能清单

- 统一 HTTP 引擎：封装、超时、重试、指数退避、连接池
- 鉴权适配器：bearer / basic / apiKey header / query token / 自定义签名（HMAC、时间戳+nonce、body 摘要）
- 凭证获取：统一走 dasep-vault
- 限流熔断：QPS、并发、失败率熔断、半开探测、降级返回（防 Agent 循环打垮 ERP）
- 字段映射引擎：路径映射、枚举转换、类型转换、日期格式、单位换算
- 报文转换：厂商响应 → 统一模型；错误码 → 统一连接器错误
- 分页抽象：offset / cursor / page 统一为迭代器
- 遥测上报：每次调用报 dasep-telemetry（只发元数据）
- 实例注册中心：连接器实例注册 / 查询 / 启停
- ★ action → Tool 桥接：把每个 action 注册为 Agent 工具 —— 这是连接器生态能否成立的分水岭；只提供 service 而不暴露 tool，等于没有连接器
- 审核声明：每个 action 可声明 requiredPermissions 与建议审核动作，交 dasep-approval
- ★ 韧性机制（T1/T7/T8）：工具超时约定、幂等键约定、按错误矩阵的自动重试 —— 见下节

## 韧性机制（T1 超时 / T7 幂等 / T8 重试）

> 架构依据：[concurrency-and-tasks.zh.md](../../../docs/dasep/concurrency-and-tasks.zh.md) §4.3、§4.4。
> 实现全在 `src/resilience/`，四个模块各管一件事、互不越界：
> `error-classify`（**该不该**重试，五分类矩阵）/ `retry-policy`（**等多久**再试）/
> `idempotency`（**凭什么算同一次**调用，与审批 `idempotencyKey` 统一口径）/
> `tool-wrapper`（**怎么装**上去）。超时约定在 `src/tool-timeout.ts`。

### ★ 为什么重试落在「工具实现层」而不是 `tools/execute` 瀑布

文档 §4.4(b) 初稿写的是「在 `tools/execute` 包一层」，核对 vendor 源码后这个落法**不成立**：

1. **cordis `waterfall` 的 `next()` 是一次性消耗品** —— `vendor/cordis/src/events.ts` 的实现是
   `const cb = cbs.shift() ?? inner`：每调一次 `next()` 就 shift 掉一个内层监听器。
   重试时再调，拿到的不是「重跑工具体」而是「继续往更内层跳」。
2. **工具超时由外层 `guard/timeout-policy` 判死**（它先注册、在外层），
   在它内层做重试，超时一到整轮就被替换成 `TOOL_TIMEOUT`，重试循环根本走不完。

⇒ 重试放在工具自己的 `execute`：每次尝试有独立 HTTP 超时，而工具级 `timeoutMs`
按**重试预算**放大（`resolveRetryAwareTimeoutMs`），保证外层不会在重试中途砍掉整轮。

### 接线方式（tool bridge 落地时照此）

```ts
const policy = resolveConnectorRetryPolicy(config)                        // 配置 → 策略（唯一映射点）
const timeoutMs = resolveConnectorToolTimeoutMs(config, action.timing)    // T1 × T8 一次算好
const tool = withToolResilience(defineTool({ ...action, timeoutMs }), {
  policy,
  businessIdFields: action.businessIdFields,  // T7：业务单号字段名（唯一能保证跨回合去重的来源）
  effect: action.effect,                      // 'read' | 'write' | 'auto'
})
assertToolTimeoutMs(tool.name, tool.timeoutMs)   // T1 强制闸门：未声明即在注册期 fail-fast
ctx.tools.register(tool)
```

### 三条护栏（缺一不可）

1. **幂等**（T7）：只有「无副作用」（`isConcurrencySafe(args) === true` 或声明 `effect: 'read'`）
   或「幂等键跨回合安全」（业务单号 / 显式 `idempotency_key`）的工具才允许重试。
   否则**即使瞬态失败也不重试** —— 这是红线，不是可调项。
2. **次数**（T8）：默认重试 2 次（`max_retry`），硬上限 `MAX_RETRIES_HARD_CAP = 4`。
3. **预算**（T8）：`retry_total_budget_ms`（默认 3 分钟）超出即放弃剩余重试，防重试风暴。

### 命名口径

配置面 snake_case（`max_retry` / `max_backoff_ms`），策略面 camelCase（`maxRetries` / `maxBackoffMs`），
映射**只在** `resolveConnectorRetryPolicy` 一处，别在调用点手拼。

## 数据所有权

connector_instance（类别 B：实例配置含私有 endpoint，属本机私有）

## 依赖

硬依赖：dasep-vault、dasep-rbac、dasep-entitlement、dasep-telemetry、dasep-approval（声明式）

> 跨插件通信只经服务与事件，禁止 import 兄弟插件（§3.2 R2）；所有 dasep 服务一律可选，读取时判空并降级（§3.2 R4）。

## 明确不做

- 不写厂商业务语义
- 不存业务数据（L-5）
- 不做授权判定（→ rbac）
- 不做工具白名单（→ skill-guard）
- 不做审核状态机

## 配置

见 [cordis.yml](./cordis.yml)，所有配置项均带类型、默认值与说明。
