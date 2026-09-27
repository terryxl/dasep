## dasep‑manager 核心管控内核

1. **业务层面插件状态管理**：监听 Cordis 插件生命周期事件，维护各个插件**业务健康 / 就绪状态视图；不接管底层真实启停，底层启停仍然由 Cordis 框架负责**。
2. **复用 Cordis 原生事件总线**：不新建一套独立事件总线；dasep‑manager 提供事件增强能力（注入 traceId、来源标记、事件监控），底层分发仍然使用 Cordis `ctx.emit / ctx.on`。
3. 对外暴露 `dasepFacade` 门面服务：**只封装系统底座能力，严禁聚合业务接口**；各个业务插件自行向 cordis ctx 注册自身业务服务。
4. 完全剥离业务存储逻辑：DB 读写全部委托`store`插件，自身不直接访问存储；剥离全部 SaaS 业务逻辑交给`dasep‑saas‑manager`。
5. 运行约束：**无论 SaaS 节点模式、本地单机模式，dasep‑manager 必须加载启动；属于 dasep 生态底座插件，依赖底层 DSH‑Cordis 框架。**

├─ dasep‑manager【必启底座插件】
│    ├─插件业务状态视图、dasepFacade门面、事件增强注入traceId
│    ├─监听会话创建事件，调用saas‑manager服务拉取用户资源，注入session会话上下文（llm key、skill白名单、connector白名单、prompt模板）
│    ├─注册waterfall中间件监听 agent/request、tools/pre‑execute，执行权限校验拦截（校验函数来自dasep‑common）
│    └─⚠️禁止：直接SaaS http调用、禁止硬编码大量业务规则

---

## hook-router（已实现 · 最小联通版）

`src/hook-router.ts` —— **DSH 原生事件 → dasep 独立钩子 的映射/扇出层**。

### 为什么需要它
DeepSeek harness（DSH）内核自带一套 cordis 事件（`tools/pre-execute`、`tools/result`、`agent/pre-step`、`agent/error` …），但**没有** dasep 发明的 `before_prompt` / `before_invoke_skill` / `before_invoke_connector` 这些名字。hook-router 订阅 DSH 原生事件，翻译成 dasep 的 7 个独立钩子并发到同一个 ctx，下游插件（telemetry / guardrail / audit）即可 `ctx.on('before_invoke_connector', …)` 分钩子订阅。

### 真实事件名证据（deepseek-harness 源码）
- `packages/core/scope/src/scoped-events.generated.ts` —— cordis 事件面
- `packages/core/session/src/known-event-types.ts` —— 会话事件词表
- `packages/extensions/tool-cordis/src/api-catalog.ts` —— 各事件 listener 签名

### 映射表（已落地）
| DSH 原生事件 | → dasep 钩子 | 备注 |
|---|---|---|
| `agent/pre-step` | `before_prompt` | **稳定**：step 开始前，prompt 未提交 |
| `turn/end` | `after_prompt` | ⚠️ best-effort：DSH 不一定 emit 此事件（仅为 session 日志），真实环境需确认边界（候选 `step/end` / `assistant/message`） |
| `tools/pre-execute`（name 匹配 connector*） | `before_invoke_connector` | waterfall，已转发 `next()` 不阻断 |
| `tools/result`（name 匹配 connector*） | `after_invoke_connector` | emit 模式，纯观察 |
| `tools/pre-execute`（name 匹配 skill*） | `before_invoke_skill` | 同上 |
| `tools/result`（name 匹配 skill*） | `after_invoke_skill` | 同上 |
| `agent/error` | `on_error` | |
| `agent/request-error` | `on_error` | waterfall，已转发 `next()` |

> ⚠️ 关于 `hook/invoked` / `hook/result`：这两个是 DSH「Claude-Code 钩子协议」的自有日志事件（跑 `PreToolUse`/`Stop` 外部钩子命令时追加），与 dasep 的 skill/connector 调用**无关**，不要用它们驱动 dasep 钩子。
> 工具名分类默认按前缀：`connector*`/`dasep-connector*` → connector；`skill*`/`dasep-skill*` → skill；其余 → 不扇出（可在 `installHookRouter(ctx, { classifyTool })` 自定义）。

### 接通真实 DSH 的前提（下一步）
hook-router 只做「观察+翻译+重发」。要真正收到 DSH 事件，必须让 dasep 插件与 DSH 处于**同一个 cordis Context**：
- **方案 A（in-process，推荐）**：把 dasep 插件经 profile 的 `cordis.yml` / `cordis.patch.yml` 挂进 DSH 运行时（DSH `runProfile()` 返回的就是那个 ctx）。注意 dasep 插件当前用公共 `cordis@3.18.1` 且 CJS，而 DSH 用 `@deepseek-ai/cordis`（fork）且 ESM —— 真机集成前需统一模块格式（建议全量 ESM）。
- **方案 B（out-of-process）**：dasep 独立进程，由桥把 DSH 事件转发进本 ctx（桥订阅 DSH 外部事件流后 `ctx.emit`）。

### 测试
见 `.workbuddy/hook-router-test.mjs`：挂载真实 hook-router + 真实 telemetry-monitor 到同一 cordis Context，发 DSH 原生事件名，验证 7 个 dasep 钩子均按名收到、无重复。
