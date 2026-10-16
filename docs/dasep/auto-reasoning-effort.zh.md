# 自动推理档位（Auto reasoning_effort）：内核能力调研 · 落地方案 · 改动清单

> 主题：产品口径要求「**默认 Auto，按用户输入自动选低/中/高档；高级面板可手动覆盖**」。
> 本文先回答前置问题——**DSH 官方内核到底支不支持这件事**——再给我们的落点与改动清单。
> 方法：逐条读 `vendor/deepseek-harness` 源码（只读，不改 vendor），2026-10-16。
> 状态：**调研已定论；实现已落地（2026-10-16，待重启 DSH 实测验证）** —— 判定层
> `src/lib/reasoning-effort.ts`、host 薄壳 `host/dasep-effort-router.ts`（已挂 dev-all
> `DASEP_HOST_PLUGINS`）、UI Auto 选项（ModelPicker 思考强度子菜单首项）、config 键
> `reasoningEffortByModel`（**per-model 档位策略**：值 = `auto` 或具体档位，没写 = 目录默认；
> 2026-10-17 从全局 `reasoningEffortMode: auto|manual` 改为 per-model——全局开关会让
> 「给模型 A 设 auto → 所有模型都被自动覆盖」）。落地前必须验的两条前置
> 见 §五（agent/request 收件路径已实现为「per-agent ctx 优先 + root 兜底」，首次命中
> 会打 payload 形状 info 日志，重启后核对）。
> 相关：运行时上下文文案见 [`runtime-context.zh.md`](./runtime-context.zh.md)；模型档案/设置见 [`config.zh.md`](./config.zh.md)。

---

## 〇、一句话结论

**内核原生没有「按用户输入自动选 reasoning_effort / 自动换模型」的能力。** 它只做两件事：
把 effort 当普通参数**透传**，以及在 `prepareCall` 里校验「该模型是否支持这个档位」。
**没有任何一行代码读 prompt 文本去决定档位。**

我们的落点不是改内核，而是挂两个官方水瀑：**`agent/pre-step`**（拿本轮用户文本）
+ **`agent/request`**（改写本次请求的 `reasoningEffort`）。判定逻辑我们自研（方案 1 规则引擎优先）。

---

## 一、核验：DSH 是否原生支持自动选 effort —— **不支持**（证据链）

### 1.1 参数的完整链路（配置值 → 线上字段）

| # | 环节 | 位置 | 事实 |
|---|---|---|---|
| 1 | agent 级配置 | `packages/core/agent/src/runtime-types.ts:32` | `reasoningEffort?: ReasoningEffortId` |
| 2 | 品牌类型 | `packages/llm/llm/src/brand.ts:67,74` | `ReasoningEffortId` 是**品牌字符串**，无枚举约束（任意字符串都能构造） |
| 3 | 取值（含持久化回落） | `packages/core/agent-loop/src/agent.ts:547` | `this.options.reasoningEffort ?? persistedReasoningEffort` |
| 4 | 请求前水瀑 | `packages/core/agent-loop/src/agent.ts:559-562` | `dispatch.waterfall('agent/request', {turn, step, signal}, () => seedConfig)`；**payload 不含用户文本** |
| 5 | 校验 / 默认填充 | `packages/llm/llm/src/index.ts:900-920`（`resolveCallWithInfo`） | 只做「模型是否支持该 effort，否则抛 `UNSUPPORTED_REASONING_EFFORT`；未传则填 profile 默认」。**无内容判定** |
| 6 | 适配器 → 线上字段 | `packages/llm/llm-pi-ai/src/adapter.ts:346` → `resolveReasoningLevel`(158-169) → `profileOptions`(115-132) | `options.reasoningEffort ?? profile.reasoning` 塞进 pi-ai SDK 的 `reasoning` 选项 → 线上 `reasoning_effort`（`adapter.spec.ts:164` 断言请求体为 `{ reasoning_effort: 'high' }`） |

### 1.2 「没有自动逻辑」的搜索范围与反证

搜过的关键词：`auto` / `route` / `router` / `classify` / `complexity` / `difficulty` / `tier` /
`thinking-effort` / `thinking_effort` / `autoSelectEffort`。命中项**全部无关**：

- `classify` 只出现在 `boot/plugin-manager` 的**插件安装失败分类**；
- `auto-review` 是 code review 的 reasoning 块**格式**校验；
- `hooks-claude-code` 里的 "best-effort" 是**日志措辞**。

最贴近的 `packages/core/agent/src/model-selection.ts` 只做「把**用户已选定的** provider/model/effort
应用到本次请求」，不读 prompt。

### 1.3 `agent-default-model` 的 effort 是「每 agent 读一次」，不是每请求

`packages/core/agent-default-model/src/index.ts:54,68`：config 每次读，但经 AgentOptions 在
**agent 创建时注入一次**（`agent.ts:547` 用 `this.options.reasoningEffort`）。
⇒ 想做 per-request 自动选，**必须挂 `agent/request` 水瀑**，改这个插件没用。

### 1.4 参考文献：官方唯一可抄的写法

`packages/core/agent/src/model-selection.ts:96-126` 是官方范例，两个水瀑都用到了：

```ts
agentCtx.on('agent/request', async (_payload, next): Promise<LlmCallConfig> => {
  const resolved = await next()
  const { reasoningEffort: _inherited, ...rest } = resolved
  return { ...rest, provider, model, ...effort === undefined ? {} : { reasoningEffort: effort } }
})
agentCtx.on('agent/pre-step', async ({ agent, messages, signal, step }, next) => { … }, { prepend: true })
```

仓库里**没有**任何 `delegate-router` / `thinking-effort` 类可比插件（`experimental/` 17 个包、
`extensions/`、`llm/*`、`core/agent*` 都查过）。网上说的社区插件不是官方内置，生产要自测。

---

## 二、⚠️ 必须修正的一个流传前提：`medium → high` 在我们这条链路上**不成立**

同事给的前提里写「DeepSeek API 把 `medium` 映射成 `high`，所以 UI 可以给 Medium」。
**本仓库查不到任何这样的映射**：

- `resolveReasoningLevel`（`llm-pi-ai/src/adapter.ts:158-169`）**只做成员校验，不做归一/夹取**：
  ```ts
  const supported = getSupportedThinkingLevels(model)
  if (supported.some(level => level === effort)) return effort as ModelThinkingLevel
  throw new LlmError(`… does not support reasoning effort "${effort}"`, 'UNSUPPORTED_REASONING_EFFORT')
  ```
  ⇒ 传了模型不支持的档位是**直接报错、请求失败**，不是静默降级成 high。
- 档位词表真源 = pi-ai 的 **7 档**：`off / minimal / low / medium / high / xhigh / max`
  （`llm-pi-ai/src/catalog.ts:69-85` 的 `THINKING_LEVEL_GATE`，它本身是个 **drift gate**：
  升级 pi-ai 若增删档位会**编译失败**，不会静默收窄）。
- **某模型实际支持哪些档位**由 profile 声明决定：`reasoningEfforts` 字典（level → wire 值，
  `catalog.ts:600-607`）叠加安装目录的 `thinkingLevelMap`；唯一判据是
  `getSupportedThinkingLevels(model)`（`llm-pi-ai/src/models.ts:59`）。
- 前端**已经**在走正确路径：`src/services/types.ts:32-35` 的
  `ModelCatalogModel.reasoning.{efforts:[{id,name}], defaultEffort?}` 直接来自 DSH `modelCatalog`。

**结论（产品口径）**：
1. UI **不能写死**「Auto / Low / Medium / High / Max」五个按钮，必须**按该模型实际支持的档位动态渲染**
   （否则用户点了一个上游不认的档位 = 报错）；这正好是现有 `modelCatalog.reasoning.efforts` 的用法。
2. 「medium 会被映射成 high」要么发生在 DeepSeek 服务端（**无法从本仓库证实**），要么是别的客户端行为。
   **不要靠它做设计**——真要给 Medium，前提是该模型 profile 的 `efforts` 里确实声明了 `medium`，
   且我们接受「服务端可能当 high 用」的语义不精确。建议一期**只暴露模型声明的档位**，
   中文档位名直接用 `efforts[].name`，不自造。

---

## 三、我们的现状（dasep 侧盘点）

| 项 | 现状 | 位置 |
|---|---|---|
| 档位真源 | DSH 持久化的模型选择；patch 默认 `provider=deepseek-official / model=deepseek-v4-pro / reasoningEffort=high`（仅当 profile 缺该行时写入） | `scripts/dev-all.js:151-156`（`DEFAULT_AGENT_MODEL_ROW`）；`buildCordisPatch` 保留用户行（L228-264）、`readUnmanagedRows`（L200-226） |
| 写入口 | `session/selectModel` RPC，**会话级** | 前端 `src/hooks/useModelCatalog.ts:258-273`、`src/pages/Settings.tsx:97`、`src/components/chat/ModelPicker.tsx:153-155`；会话就绪后同步 `src/components/chat/useChatSession.ts:1496-1506` |
| 前端消费 | 只把该模型的 `defaultEffort` 带上下发；**没有独立的档位选择器** | `src/services/types.ts:21-25,32-35,76-78`；`src/store/modelStore.ts:23-27` |
| Auto 概念 | **不存在**（全仓无对应实现或先例） | — |
| `dasep-common` | 无 effort 类型 / 枚举（档位词表真源只在 DSH `modelCatalog`） | `dasep-common/dist/types/model.types.d.ts` |
| `host/dasep-models.ts` | 只管 Embedding / Rerank（无 effort 字段）；LLM 走 `llm-pi-ai.providers` | `host/dasep-models.ts:5-9,247-291` |

⚠️ 关键约束：**`'auto'` 不能塞进 `selectModel`**（DSH 会抛 `UNSUPPORTED_REASONING_EFFORT`）。
⇒ Auto 必须表达在**我们自己的偏好配置**里，DSH 侧永远保留一个合法档位，由我们在每请求覆盖。

---

## 四、实现方案（方案 1：规则引擎 + Auto 默认 + 手动覆盖）

### 4.1 判定层：纯函数放 `dasep-desktop`（**纯客户端，不进 dasep-common**）

新增 `dasep-desktop/src/lib/reasoning-effort.ts`，**只放纯逻辑、不带 IO**。
（2026-10-16 用户口径：dasep-common 是云端 / 公共层，桌面端功能一律落 `dasep-desktop`；
本判定仅本地使用、无云端下发诉求，**不需要**进 dasep-common，也就不存在子路径 / barrel
拖 Node-only 模块进浏览器构建的问题。）

```ts
pickEffort(input: { text: string; hints?: { attachmentCount?: number; referencedFiles?: number; } })
  : { effort: 'low' | 'high' | 'max'; reason: string }
```

判据优先级（同事给的规则，落地成确定顺序）：
1. **能力需求面**（最高）：需要多工具 / 多文件 / 跨文档交叉 → `max`；
2. **文本长度**：很短（< ~200 token）→ 倾向 `low`；
3. **关键词**：`合同/比对/验算/推演/多文件/交叉校验/风险审查` → 升档；`摘要/润色/邮件/改写/翻译/清单` → `low`；
4. **兜底 `high`**（宁可保守，不猜）。

⚠️ 值导入：前端若在浏览器侧 import 该纯函数，**不要**走 `dasep-common` 主 barrel；
本函数在 `dasep-desktop` 内，正常相对路径引用即可（无 dasep-common 的 Node-only 依赖问题）。

### 4.2 挂载层：新增 host 薄壳 `host/dasep-effort-router.ts`（DSH 进程）

与 `host/dasep-approval.ts` 完全同款的口径：**只 import 本地 `src/lib/reasoning-effort.ts` 与
`dasep-config` 桥**（不 import 任何 `@deepseek-ai` 运行时包；判定层在 dasep-desktop 内，
无 dasep-common 依赖）、listener 用最小结构化断言、`apply()` 里 `ctx.on(...)`、日志走
`getDefaultLogger('dasep-effort-router')`（惰性取用）。两个水瀑：

- **`agent/pre-step`**（`agent.ts:277`）：payload `{ agent, messages, signal, step }`，`messages` 即本轮
  用户消息 ⇒ 过滤出 user 文本，按 `agent.id` 存进模块级 Map（**按 turn 覆盖、消费后清理**，避免串轮）。
- **`agent/request`**（`agent.ts:559`）：`await next()` 拿到 `LlmCallConfig`，**仅在 Auto 生效时**改写
  `reasoningEffort`；手动档一律放行 DSH 的值。

装配：写进 `scripts/dev-all.js` 的 `DASEP_HOST_PLUGINS`（`file://` 直载 `.ts`，`--ensure-dsh-env`
即热重载）——**不要**塞进 `dasep-frontend.patch.yml`（那个 overlay 不在 dsh-hmr 监听列表里）。

### 4.3 优先级与开关

- 偏好真源：**`~/.dasep/dasep-desktop/config.yml`**（桌面端偏好统一存放，见
  `config.zh.md` §8 —— 刻意**不绕 DSH settings**：早期「默认工作空间」误走 DSH 命名空间被
  `dev-all` 重启整体重写导致设置丢失，决策走宿主 `dasep-config` 桥独立 YAML；`config.yml`
  当前已含 `defaultWorkspace` / `defaultModels`，本功能键与之同源、同样即时生效无需重启）。
  **`reasoningEffortByModel: { "<provider>:<model>": "auto" | <档位id>, ... }`**（per-model 档位策略，
  2026-10-17 从全局 `reasoningEffortMode: auto|manual` 改为按模型记——全局一个 mode 会让
  「给模型 A 设 auto → 所有模型都被自动覆盖」）：
  - 值 `auto` → 该模型走 host 自动判定（effort-router 按用户文本选档）；
  - 值 = 具体档位 id（`off/low/high/max` 等）→ 手动档，effort-router 直接改写为它；
  - **模型没写 / 空 → 放行目录 `defaultEffort`，不干预**。
- 读写方：宿主桥 `host/dasep-config.ts`（`getDesktopConfig()` / `setDesktopConfig()`，浅合并顶层键
  原子落盘）——与现有 `defaultWorkspace` 同一入口，**不新增存储机制**。
- 优先级：**模型表里的策略 > 目录 defaultEffort**（产品口径）；模型没写时 host 薄壳**完全不介入**，
  保证「高级面板选了什么就是什么」，也让 DSH 的持久化选择语义不被污染。
- 前端：`ModelPicker` 「推理档位」选择器 = `Auto` + **该模型实际支持的档位**（动态渲染）；
  Auto 时 `useChatSession` **不下发** effort（或下发一个合法底值），由 host 覆盖。
- UI 显示名全中文（2026-10-17 用户要求：自动/关闭/低/高/最高），**config 与下发值保持英文
  id 不变**（`auto/off/low/high/max`）——映射在 `catalogView.ts` `EFFORT_NAME_ZH`，只换名不改 id。

### 4.4 夹取（必须，否则请求会失败）

判定结果必须落在该模型支持的档位里：
- 前端侧有 `modelCatalog.reasoning.efforts` 可用；
- host 侧若拿不到（见 §五.2），**一律回落 `high`**（绝大多数推理模型都声明了 high），
  宁可「没省到钱」也不能把请求打挂。
- ⚠️ 与 2026-10-16 effort 降级补丁的关系：vendor `llm-pi-ai` 已被 `scripts/patch-pi-ai-effort.mjs`
  改为「模型不支持某档 → 去 effort 正常调用（不再抛 `UNSUPPORTED_REASONING_EFFORT`）」。补丁
  只保证**请求不失败**；夹取仍要做——否则判成 `max` 而模型不支持时，实际走的是「无 effort」
  （默认档），与用户预期 / Auto 语义不符（见 §七「UI 与真实档位不一致」）。

---

## 五、落地前必须先验的两条前置条件

1. **我们的 host 插件能否在 root ctx 收到 agent-scope 的 `agent/pre-step` / `agent/request` 水瀑？**
   已有先例：`system-prompt/assemble`（`dasep-prompt` 在跑）、`tools/pre-execute`（`dasep-skill-guard`）、
   `approval/request`（`dasep-approval`）都是 root 侧监听并生效。但这两条是 `agent.ts` 的
   `dispatch.waterfall`，**必须实测**（先加一条 info 日志看 listener 是否被调用）。
   若不进：退路 = 通过 agent 服务/事件拿到 `agentCtx`，在 **agent scope 内**挂载（官方写法见 §1.4）。
2. **host 侧能否拿到「该模型支持的档位清单」**（供 §4.4 夹取）？拿不到就固定 `high` 兜底。

---

## 六、改动清单（文件级）

> 2026-10-16 用户口径修订：**全部落 `dasep-desktop`**（判定层不进 dasep-common；
> 配置统一 `~/.dasep/dasep-desktop/config.yml`）。

| # | 文件 | 动作 |
|---|---|---|
| 1 | `dasep-desktop/src/lib/reasoning-effort.ts` | **新增**判定纯函数 `pickEffort`（含 `reason` 回传便于日志/调试）；仅本地使用，不进 dasep-common |
| 2 | `dasep-desktop/tests/reasoning-effort.test.ts` | **新增**单测：三档判定边界、兜底 high、关键词双向用例（与既有 tests 同级） |
| 3 | `dasep-desktop/host/dasep-effort-router.ts` | **新增** host 薄壳（`agent/pre-step` 存文本 + `agent/request` 改 effort；口径同 `dasep-approval`） |
| 4 | `scripts/dev-all.js` | `DASEP_HOST_PLUGINS` 加 `{ id: 'dasep-effort-router', file: 'dasep-effort-router.ts' }` + 注释说明 |
| 5 | `host/dasep-config.ts` + `~/.dasep/dasep-desktop/config.yml` | 加键 `reasoningEffortByModel`（per-model 档位策略表：值 `auto`\|档位 id，key=`provider:model`；2026-10-17 从全局 `reasoningEffortMode`+`reasoningEffortManualByModel` 合并简化而来）；走既有 dasep-config 桥（浅合并原子落盘），**不新增存储机制** |
| 6 | `src/components/chat/ModelPicker.tsx`、`src/pages/Settings.tsx` | 加档位选择器：`Auto` + 模型实际档位；默认 Auto。**UI 形态参考豆包客户端**（模型详情面板内「思考强度」行 → 左弹档位子菜单，动态渲染 `reasoning.efforts`，见 §八.1 与参考截图） |
| 7 | `src/components/chat/useChatSession.ts` | Auto 时不下发 effort（手动时才 `selectModel`） |
| 8 | `src/services/types.ts` | 如需「Auto」哨兵类型，在此声明（沿用现有 `ModelSelection`） |

---

## 七、风险与坑

- **一轮多步**：`agent/request` 每步都跑（一轮 N 步 = N 次请求），文本 Map 必须**按 turn 清理**，
  否则把上一轮的判定带到下一轮；同一轮内也不建议逐 step 重判（档位抖动 + 前缀缓存失效）。
- **文本提取**：`messages` 里有多模态块、工具结果、系统注入（我们的 `dasep:runtime-context` 段也是
  user-role 消息）——只取**真正的用户输入**，别把注入段算进长度，否则永远判 `max`。
- **子代理**：`agent/pre-step` 子代理也会触发，判定规则可复用；注意别拿父会话的文本。
- **成本**：规则引擎零额外 token（推荐）；若后续上「小模型分类器」，每轮多一次调用，
  延迟与费用都要算进产品口径（P2 再议）。
- **UI 与真实档位不一致**：Auto 时 DSH 侧仍存着一个合法档位（如 high），
  **UI 不能把它显示成「当前选择」**，否则用户以为自己在用 high 而实际是 Auto。
- **DeepSeek 服务端语义未证实**：见 §二，文案不要承诺「Medium = 介于 low 与 high 之间」这类精确语义。

---

## 八、与「上下文成本 / 工具集」的联动（**两处修正**）

> 完整证据链见 [`token-cost-and-tool-profile.zh.md`](./token-cost-and-tool-profile.zh.md)。

有过一版方案是「Auto / low → 轻量工具集；high / max → 加载完整工具集」。**这条不能照做**，两处要改：

1. **不能按轮或按 effort 切工具集。** DSH 把「工具目录保持不变」当作缓存前提 ——
   `scripts/preset-dasep.yml:57` 的 plan-mode 文案原文："The tool catalog stays the same across modes
   **for request-cache stability**."；工具声明位于请求**最前段**，一变则前缀缓存整段失效
   ⇒ 省下的约 2k token 会换来丢掉几万 token 的缓存命中。**切换只能发生在「新会话开始前」**
   （preset 注册表支持按 agent `select`，见新文档 §四末）。
2. **低档 effort 省不到「底座」。** `reasoningEffort` 影响**输出 / 思考** token；
   单轮「你好」的 6.6k 是**输入底座**（system + tools + history），与 effort 无关。
   省底座只有三条路：裁工具、砍 system / context、吃前缀缓存。

**正确形态**：工具集用**单 preset 静态裁剪**；「能力升降」交给已有的 `tools/pre-execute` 闸门
（`dasep-skill-guard` / 审批）做「禁调用」——**不改变工具目录** ⇒ 不破缓存；effort 只当
**输出成本 / 质量**旋钮，即本文 §四 那套。

### 八.1 2026-10-16 实测定稿：能力字段落盘 + 「读不到即不支持」

> 用户口径（铁律）：**支持的才下发，没有获取到支持就认为不支持**；**不写运行时反查兜底**。
> 能力字段 `defaultEffort` 等**在添加模型时就保存起来，用的时候直接读**；
> **云端拉取的企业模型也要有同样字段**。

**能力字段契约（存 = `writeLlmModel`，读 = `capabilityFields`）：**

| 层 | 字段 | 说明 |
|---|---|---|
| `LlmModelProfile` | `input?` / `reasoningEfforts?: false \| Record<string,string>`（原有 `contextWindow` / `maxTokens`） | 模型级能力 |
| `LlmRouteProfile` | `reasoning?: string` | 目录 `reasoning.defaultEffort` 的真源（vendor `adapter.ts`：`options.reasoningEffort ?? profile.reasoning`） |
| `OrgModelView`（企业模型） | 同名字段 | 云端下发什么就带什么 |

铁律实现：`capabilityFields()` 里 `defaultEffort` **只在档位字典非空时才带**；
`draftSupportsReasoning()` 判定「`false` / 空 / 缺席 = 不支持」。

**保存链路（原先能力在半路被丢，已修）：** `testModel` 返回的 `LlmDiscoveredModel[]`，
在 `ModelSettings#testDraft` 被 `.map(m => m.id)` 削成 `string[]` ⇒ 改成**原样传**；
`TestOutcome.models` 类型改 `readonly LlmDiscoveredModel[]`；弹窗 `discovered` state 存完整条目；
新增 `capabilityFromDiscovered()`，**只带探测真读到的** `contextWindow` / `maxTokens` /
`inputModalities`，**`reasoningEfforts` 永远不从探测带** —— vendor `LlmDiscoveredModel`
（`llm/src/types.ts`）没有 reasoning 字段，`catalog.ts` 原注释也写明
「no listing endpoint reports a model's reasoning」。

**host 侧不再下发 effort（与 §4.2 原方案不同）：** `host/dasep-auto-tool-profile.ts` 里
原「light→low / strong→high」整段、以及曾加过的 `ctx.get('llm').resolveModelInfo` 反查 +
60s 缓存 + `pickEffort` 猜值，**全部删除**（那些正是用户说的「兜底」）。host 拿不到已保存的
能力 ⇒ 按不支持 ⇒ 一个字都不发。理由：vendor `resolveCallWithInfo` 对「传了不支持的 effort」
**硬抛** `UNSUPPORTED_REASONING_EFFORT`（整轮失败，非降级）。

⚠️ **两条「没有 UI 写入」的事实**（排查时确认）：① `config.yml` 无 `mode` 键，且前端无任何
地方写它 ⇒ host `currentMode()` 恒为 auto；② **没有手动 effort 选择器**（只有选模型时自动带
`defaultEffort`）。⇒ 「设置 low / high」目前只能靠手改 yml 或由模型声明驱动。
（**2026-10-16 更新**：② 的**选择侧**已落地 —— 对话页 `ModelPicker` 弹层悬停模型行向左飞出
详情面板（弹层贴屏幕右缘，向右无空间），面板内「思考强度」行再向左弹一级档位子菜单，
动态渲染 `reasoning.efforts`，点档位对该模型重发 `session/selectModel`；纯函数在
`catalogView.ts#effortOptions` / `activeEffortId`。

**UI 参考（截图方式）**：形态照豆包客户端「模型详情」弹窗 —— 详情面板内一行
「思考强度」+ 当前档位（如「高」），悬停 / 点击**向左弹子菜单**列出档位（低 / 中 / 高…），
选中即高亮；同一布局语言复用于我们已落地的 ModelPicker 详情面板。
参考截图：`docs/dasep/ref-ui-thinking-intensity.png`（豆包客户端 2026-10-16 实拍：
模型详情 = 消耗速度 / 思考强度 / 上下文窗口 三行 + 左侧模型档位列表；Auto 档在其「快速 /
均衡 / 极致」档位语义中体现 —— dasep 侧对应 `Auto + 模型实际档位`，Auto 默认）。

**声明侧已按用户要求撤回（同日）**：曾给 `AddModelDialog` 加过「推理档位」声明区
（`EFFORT_LEVELS` = pi-ai 7 档去掉 `off`、wire 值恒等映射，写 `reasoningEfforts` + route 级
`reasoning`，显式「不支持」写 `false` 并连带 `delete next.reasoning`），配套的还有
`SettingModel` 能力字段、`providerFromRoute` 经 `capabilityFields` 携带、
`ModelSettings#openEdit` 回填 —— **五个文件已 `git checkout` 全部还原**。用户口径：
「模型编辑弹窗保持原来的样子」。
⇒ **现状**：只有目录自带推理能力的模型（pi-ai 安装目录里声明了 `reasoning` 的，或企业档案
下发过的）才会出现「思考强度」；手动添加的模型没有声明入口，按「读不到 = 不支持」整块隐藏。
注：此前若已用该入口声明过档位，档案里的 `reasoningEfforts` **不受还原影响**（读取端
`capabilityFields` 是既有逻辑），只是没法再从 UI 增改。

① 已落地（2026-10-16）：**Auto 档已实现** —— host 判定路由
`host/dasep-effort-router.ts`（`agent/pre-step` 存文本 + 当前模型路由（agent.options）、
`agent/request` 按 config `reasoningEffortByModel` 查表改写 effort：`auto`=按文本判定、
档位=手动改写、没写=放行目录默认；2026-10-17 去掉全局 `reasoningEffortMode`；
判定纯函数 `src/lib/reasoning-effort.ts`，`max→high` 保守夹取）；UI 的 ModelPicker
「思考强度」子菜单首项「自动」（点它写该模型 `auto` 并对模型重发 selectModel 不带 effort，
DSH 留 defaultEffort 底值）；档位显示名中文化（`catalogView.ts` `EFFORT_NAME_ZH`），
config/下发值保持英文 id。改动清单见 §六；单测 `tests/reasoning-effort.test.ts`
（14 例，46/46 全绿）。待重启 DSH 后按 §五.1 的 payload 形状日志核对 agent/request
走 per-agent 还是 root 兜底路径。）

**与工具档的关系（现状 = 解耦）**：工具档由 `mode`（缺失即 auto）+ `selectToolProfile(text)`
决定，与 effort **互不影响**。用户期望的语义（未设置 / low → auto 过滤；high → 全量不过滤）
**尚未实现**；若要打通，需一个可落盘、host 可读的统一档位开关（写 `config.yml`），
且 effort 下发仍独立按「模型是否声明支持」判定 —— 两条轴不互相绑架。

---

## 九、相关文档

- 每轮 token 成本 / 工具集档案（底座拆解 · deferLoading 判定 · 缓存）：[`token-cost-and-tool-profile.zh.md`](./token-cost-and-tool-profile.zh.md)
- 运行时上下文替换（`dasep-prompt`）：[`runtime-context.zh.md`](./runtime-context.zh.md)
- host 插件挂载 / insert 块：`plugin.zh.md`、`dsh-skill-scanning.zh.md`（§三装配链）
- 偏好配置真源与设置项四件套：`config.zh.md`
- 模型档案 / 模型目录：`config.zh.md`、`dasep-api.zh.md`
