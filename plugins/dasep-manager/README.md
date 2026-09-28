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

---

## 云端模型下发（已实现 · mock 版）

`src/model-provision.ts` —— 从 SaaS 拉管理员配置的三个模型，**LLM 写进 DSH 内部存储**，embedding / rerank 登记到 dasep 自己的模型表。

### 云端存 3 个模型：LLM / embedding / rerank

| 种类 | 落点 | 说明 |
|---|---|---|
| **LLM** | **DSH 内部存储** | 写 `ctx.settings['llm-pi-ai'].providers.<id>` + `ctx.credentials` 凭证库。这与用户在本地「添加模型 provider」写的是**同两处**、同形状，效果等价 |
| **embedding** | dasep 模型登记表 `ctx.dasepModels` | DSH 源码里**没有** embedding/rerank 的模型配置面（全仓搜不到），这类能力属 dasep RAG 侧，只能由 dasep 自己持有 |
| **rerank** | 同上 | 同上 |

> RAG 侧取用：`ctx.dasepModels.get('embedding')` / `.get('rerank')`。

### DSH 侧写入形状（对齐 `packages/llm/llm-pi-ai`）
```
ctx.credentials.set('DASEP_SAAS_LLM_API_KEY', '<明文 key>')   // 凭证引用名必须是 shell 标识符
ctx.settings.update('llm-pi-ai', {
  providers: {
    'dasep-saas-llm': {
      displayName: '…', apiKeyEnv: 'DASEP_SAAS_LLM_API_KEY',
      api: 'openai-completions', baseURL: '…',
      models: [{ id: 'deepseek-chat', name: '…', contextWindow: …, maxTokens: … }],
    },
  },
})
```
- 凭证引用名规则照抄 DSH 的 `deriveKeyRef()`（`packages/client/ui-settings-models/src/client/store.ts`）。
- `update` 走合并语义，不会覆盖用户已有的其它 provider；若该路径非 volatile 字段被拒，会自动退回 `mutate` 路径寻址写入。
- 明文 key **只进凭证库**，不进 settings。

### 本地单机模式（http 为空）
不加载 `dasep-saas-manager`（改加载 `dasep-local-manager`）时，`DasepHttpClient.getGlobal()` 为 `undefined`，
本模块**只打一行日志**后直接返回，不写任何东西：
```
[dasep-manager] 本地单机模式：dasep-saas-manager 未挂载或未连上 SaaS（http 为空），跳过云端模型下发。
```

### 插件顺序无关
若 `dasep-saas-manager` 挂载晚于本插件，首次 ready 时 http 仍为空 → 打跳过日志 → 收到 `dasep/saas-online` 事件后自动补跑一次。
（没用 cordis 的 `internal/service`：那个事件带 isolate 过滤，跨 fork 收不到，实测无效。）

### 配置项（`cordis.yml`）
| 键 | 默认 | 说明 |
|---|---|---|
| `model_provision_mode` | `mock` | `mock` 用内置模拟载荷；SaaS API 就绪后切 `remote` |
| `models_path` | `/api/v1/nodes/models` | mode=remote 时的接口路径 |
| `llm_settings_ns` | `llm-pi-ai` | DSH settings 命名空间，若 profile 改了 llm-pi-ai 实例 id 需同步 |
| `llm_provider_id` | `dasep-saas-llm` | provider 路由 id |

### 测试
见 `.workbuddy/model-provision-test.mjs`，三个场景：
- **A 本地单机模式**：不挂 saas 插件 → 只打一行日志，settings/credentials 零写入；
- **B SaaS 模式**：挂 saas 插件 → 单例注入 `ctx.dasepHttp` → 三模型到位、LLM 写进 DSH、明文 key 不入配置；
- **C 顺序颠倒**：manager 先挂载 → 首次跳过 → saas 上线后补跑成功。
