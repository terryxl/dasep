# 每轮 token 成本与工具集档案（口径 · 底座拆解 · deferLoading 判定 · 与 Auto 档位联动）

> 主题：把「一次请求到底花了多少 token、花在哪、还能砍什么」讲清，并给工具集裁剪的落地口径。
> 来源：2026-10-16 逐条读 `vendor/deepseek-harness` 源码（只读，不改 vendor）+ 真实会话日志实测
> （session `bffce16d` 单轮「你好」、同会话 7 轮）。
> 状态：**用量口径修复与可见化已落地**（§一）；**工具裁剪 / 缓存埋点均未动手**（§八）。
> 相关：自动推理档位 [`auto-reasoning-effort.zh.md`](./auto-reasoning-effort.zh.md)；
> 运行时上下文文案 [`runtime-context.zh.md`](./runtime-context.zh.md)。

---

## 〇、结论三句

1. **口径已修好，数字可信**：一轮 = N 次模型调用，**每次调用都重发全量上下文** ⇒ 整轮用量必须
   **累加**（落在投影层 `TurnProjection.usage`），不是取末步。实测同一轮末步 **10.7k**、累计 **30.7k**。
2. **「你好」6.6k 的根因是架构机制、不是 bug**：单请求底座 ≈ 工具定义 **5.4k（82%）** + 系统提示
   **848** + runtime-context **354** + 正文 2。
3. **同事给的 ① / ② 只能选 ①**：`deferLoading` 在我们这条链路上**今天不可能生效**（证据链见 §三）；
   且「Auto 用轻量工具 / high 加载全套」**必须改成按会话固定**，否则会把前缀缓存整段打掉（§七）。

---

## 一、用量口径修复：已落地（别重造）

| 项 | 落点 | 说明 |
|---|---|---|
| 累加口径 | `src/components/chat/projection/chatProjection.ts` 的 `TurnProjection.usage`（L113-151）+ `addUsage`（L238-245） | 一轮内每次模型调用各计一份；复用签名含 usageKey，纯工具步只改用量不改节点数时也能失效重算 |
| 为什么放投影层 | 同上 L127-137 注释 | 正文与思考皆空的**纯 tool-call 步不投影成节点**（由 tool/call 事件表达），但它的 usage 是真实花掉的；渲染层扫「可见节点」必漏 |
| 单测 | `tests/chat-projection.test.ts`（8 例）、`tests/process-groups.test.ts` | 累计 30699 ≠ 末步 10660 / 缺项按 0 / 无 usage→null / 纯工具步照样计入 / 复用失效 / 引用稳定 |
| 使用方 | `ChatHistory.tsx` 直接读 `pt.usage`；`ExecutionBlock.tsx` 页脚渲染 | 渲染层不再自己统计 |

调用链「请求底座」可见化（同一批工作）：`src/components/chat/chain/chainEntries.ts` 新增 `request` 条目
（`system/message` 系统提示 + `request/header` 工具定义），渲染成「请求底座 · 工具 N 个 · ≈X tok」，
按体积降序。⚠️ `request/header` **只在工具集/配置变化时落一条**（实测 7 轮会话仅 1 条）⇒ 面板只在首轮显示，
detail 里已加「沿用」说明，别误读成「后面几轮不带工具」。

---

## 二、底座构成（实测：单轮「你好」= 6559 input token）

| 项 | 体积 | ≈token | 占比 |
|---|---|---|---|
| 工具 schema（24 个） | 19444 字符 | **5371** | **82%** |
| 系统提示 | 3051 字符 | 848 | 13% |
| runtime-context（我们的 `host/dasep-prompt.ts` 文案） | 1276 字符 | 354 | 5% |
| 用户输入「你好」 | 7 字符 | 2 | — |

换算口径：**字符 → token ≈ 3.6:1**（英文 JSON 实测校准；**非计费口径**，真实用量只认
`assistant/message.data.usage`）。

24 个工具逐个体积（字符，降序）：

```
workflow 3389 │ pwsh 3151 │ edit 1076 │ subagent_fork 1014 │ update_goal 984 │ subagent 974
todo_write 856 │ write 799 │ glob 750 │ grep 702 │ list_agents 661 │ job_output 615
create_goal 577 │ send_message 527 │ exit_plan_mode 472 │ interrupt_agent 440 │ read 438
read_image 389 │ job_kill 370 │ skill 332 │ web_search 323 │ web_fetch 242 │ get_goal 170 │ job_list 168
```

⚠️ 这 24 个是**运行期实际下发**的集合（来自会话日志），**不等于**按 `scripts/preset-dasep.yml` 里
enabled 的 `tool-*` 插件去数源码所得（那样会数出 27+ 个）：`ask_user_question` / `present` /
`list_subagent_models` / `compact` 等**没出现在该会话清单里** ⇒ 能力注册是**条件性**的（随会话模式、
配置、挂载的 attachments 变化）。**要数字就量运行期日志，别数源码。**

---

## 三、`deferLoading` 判定：今天不可行（决定性证据）

同事的表述是「不确定 DeepSeek API 支不支持 defer」。实际结论不是「不确定」，而是**内核会在半路把它
剥掉或抛错**，且**没有配置注入路径**：

1. **它是 Anthropic 的 `defer_loading` 术语**，不是 DSH 自造：
   `llm/llm/src/types.ts:474-479`（`deferLoading?: true`，注释原文 "Uses Anthropic's defer_loading
   terminology"）。
2. **它是「工具定义级」字段，只有工具源码能声明**：`core/tools/src/schema.ts:499-500`（`ToolDefinition`）
   → `defineTool({ …, deferLoading: true })`（`schema.ts:595`）；`core/tools/src/index.ts:1283,1292`
   与 `core/system-prompt/src/index.ts:586-590` **只透传该字段**，既不算也不新增。
   ⇒ 想给现有 24 个工具开延迟加载，**只能去改 vendor 各工具包的源码**（违反「不改 vendor」）。
3. **真正生效还需「路由声明 `toolUpdate`」**（`llm/llm/src/types.ts:407-420`）：
   - **未声明**（= 我们的默认模型 `deepseek-v4-pro`，以及**全部** pi-ai 路由）⇒ 内核在
     `projectToolUpdates` 里**把 `deferLoading` 剥掉、照旧全量下发**（`llm/llm/src/content.ts:427-437`）
     ⇒ **静默零收益，连错都不报**；
   - **已声明**且 deferred 工具走到 pi-ai 路由 ⇒ 适配器**硬抛**
     `LlmError('Deferred tool loading is not supported yet', 'UNSUPPORTED_CONTENT')`
     （`llm/llm-pi-ai/src/context.ts:129-134`）；
   - 全量 `DEFAULT_MODELS` 里**只有 `deepseek-flash` 声明了 `toolUpdate: 'addition-only'`**
     （`llm/llm-deepseek/src/models.ts:8-14`）；`deepseek-v4-pro` **没有**（L16-20）；
   - 我们的默认模型行 = `deepseek-official` / `deepseek-v4-pro`（`scripts/dev-all.js:151-156`）。

**结论：方案 ②（先开 `deferLoading`、不动工具集）一期直接排除。** 唯一可行路径是「改 vendor 工具源码
逐个声明 + 只挑声明了 `toolUpdate` 的模型跑」，两条都不可接受。

---

## 四、工具集裁剪：落点是 `scripts/preset-dasep.yml`，不是 profile patch

- ✅ **正确落点 = `E:\Project\dasep\scripts\preset-dasep.yml`**（**我们的**文件）。工具插件就在它的
  `plugins:` 子列表里；开关写法照 `tool-ralph`：加一行 `disabled: true`。
  该文件由 `scripts/dev-all.js:43,243-244` 读取并写进 dasep profile，**dev-all 不会覆盖它**。
- ❌ **不要改 `~/.dasep/dsh/profiles/dasep/cordis.patch.yml`**：那是**生成物**，dev-all 每次重写
  `agent-default-model` / `agent-preset-registry` / `preset-dasep` / `insert` 四块，手改会被盖掉。
  （同事说的「修改 `cordis.patch.yml` 的 tool 配置」就是踩这个坑，口径要改。）
- **一期建议「先砍重家伙」而不是一口气砍到 5 个**：`workflow 3389` + `pwsh 3151` +
  `subagent_fork 1014` + `subagent 974` ≈ **8.5k 字符 ≈ 2.4k token**，占底座 **45%**，且不动办公刚需
  （read / write / edit / glob / grep）。
  ⚠️ 砍 `pwsh` 会**直接废掉 `.workbuddy/*.py|mjs` 那套脚本能力** —— 「办公需不需要」得产品拍板。
- **两套 preset（办公精简 / 高级全套）技术上可做**：preset 注册表支持 `default` / `selectedDefault`
  （`preset/agent-preset-registry/src/index.ts:53-55`）以及 `@Remote('select')` 的**按 agent 切换**
  （L318-326，会往会话落 `agent-preset/selected` 事件）⇒ 但**有缓存代价，见 §七**。

---

## 五、前缀缓存：内核链路是通的，缺口在我们前端

- **内核有货**：`TokenUsage.cacheReadTokens / cacheWriteTokens`
  （`llm/llm/src/types.ts:186-187`）；DeepSeek Messages 侧把 `cache_read_input_tokens` /
  `cache_creation_input_tokens` 翻进来（`llm/llm-deepseek/src/translate.ts:36`，L159 的 total 也含 cache）；
  pi-ai 侧映射 `usage.cacheRead / cacheWrite`（`llm/llm-pi-ai/src/stream.ts:29-30`）。
- **内核还有一层现成计量**：`@deepseek-ai/dsh-token-meter` **已挂在 base bundle**
  （`vendor/deepseek-harness/packages/bundle/base/cordis.patch.yml:337`），提供
  `tokenUsage` / `contextPressure` / `contextBreakdown`；轮次折叠在
  `llm/token-meter/src/turn-usage.ts`（**含 cache 字段校验**）。⇒ 白捡的观测层，我们现在没消费。
- **我们的缺口（纯前端小改）**：`ProjectionUsage`（`chatProjection.ts:52-57`）**没有 cache 字段**，
  `addUsage`（L238-245）只累加 input / output / total / reasoning 四项，
  `ExecutionBlock.tsx:301-306` 只显示输入/输出 ⇒ 「缓存埋点」= 加 2 个字段 + 页脚多两位。
- **「现在看不到缓存」要分两种可能，必须实测区分**：① 服务端确实没返回（未命中 / 该端点不支持）；②
  返回了但被中途丢弃。判据：**看同一会话的第二轮**（前缀理应变 `cacheRead`）——首轮本来就不会有
  `cacheRead`，拿首轮数据下结论是无效的。
- **前缀约束（同事说对了一半）**：缓存只覆盖**连续不变的前缀**。请求顺序是 system + tools 在最前、
  之后才是历史 ⇒ **任何一处变、整段前缀失效**。runtime-context（354 token）确实是**动态段**，而它被
  拼进 system 区 ⇒ 它一变就打断缓存。但注意：我们 `dasep-prompt.ts` 的文本是**按档位生成的常量**，
  **同一档位内稳定、不随会话内容变化**，所以它本身**不破坏**前缀；真正打断前缀的是 ②「换档 / 换工具集」。
- **稳定工具列表**与**稳定 system** 是一组动作：两者都在请求最前段，任一抖动都清零缓存收益。

---

## 六、历史膨胀：独立成本轴，且已有机制

- 工具底座是**常量开销**，历史上下文是**随轮次持续增长**的开销 —— 两个独立项。turn7 的 30.7k 主要来自
  「一轮 N 次调用 × 每次全量上下文」的叠加效应。
- 内核压缩链路**已装配**：`compaction-basic` + `command-compact` + `compaction-tool-result-pruner`
  （`scripts/preset-dasep.yml:64-80`，`thresholdChars: 8192`）⇒ 长会话治理走它，**不用自造**。
- ⚠️ **reasoning 块随历史回传**是隐性放大器：DeepSeek 适配器把 assistant 的 thinking 原样序列化回放
  （`llm/llm-deepseek/src/serialize.ts` 的 thinking 分支，改不了）⇒ **每段思考永久计入后续所有请求的输入**。
  降 effort 顺带压这一块。

---

## 七、与 Auto 档位联动：**两处必须修正**

同事的联动方案是「Auto / low → 轻量工具集；high / max → 加载完整工具集」。两处要改：

1. ❌ **不能按轮或按 effort 切工具集。** DSH 把「工具目录保持不变」当作缓存前提 ——
   `scripts/preset-dasep.yml:57` 的 plan-mode 文案原文："The tool catalog stays the same across modes
   **for request-cache stability**."；工具集变化会触发 `core/agent-loop/src/agent.ts:397` 的
   `toolsChanged`，对**未声明 `toolUpdate`** 的路由就意味着**每轮重新全量声明**，而工具声明位于请求最前段
   ⇒ 前缀缓存从最前段就废掉。**省下的 2k token，换来丢掉几万 token 的缓存命中，纯亏。**
   切换只能发生在**新会话开始之前**（或按会话档位固定）。
2. ❌ **低档 effort 省不到底座。** `reasoningEffort` 影响的是**输出 / 思考** token；「你好 6.6k」是
   **输入底座**（system + tools + history），**与 effort 无关**。省底座只有三条路：裁工具（§四）、
   砍 system / context（§二 第三行）、吃缓存（§五）。
3. ✅ **正确形态（一期）**：
   - 工具集：**单 preset 静态裁剪**（按办公刚需），**不用 effort 驱动**；
   - 能力升降：用**已有的 `tools/pre-execute` 闸门**（`dasep-skill-guard` / 审批）做「禁调用」，
     **不改变工具目录** ⇒ 不破缓存。代价是那些工具的 schema 仍占位，属自觉取舍；
   - effort：只作为**输出成本 / 质量**旋钮（口径照 [`auto-reasoning-effort.zh.md`](./auto-reasoning-effort.zh.md)）。
4. **二期若真要「两套 preset」**：用 registry 的 `select`（**新会话前**选），并在产品口径里写明
   「切 preset 后前缀缓存重建、首轮变贵」。

---

## 八、改动清单（按 ROI 排序）

| # | 优先级 | 动作 | 落点 | 风险 |
|---|---|---|---|---|
| 1 | **最高** | 工具集静态裁剪：给 `tool-*` 行加 `disabled: true`（建议先砍 `workflow` / `subagent_fork` / `subagent`；`pwsh` 待产品定） | `scripts/preset-dasep.yml` | 零代码、可回滚、**不破缓存**；代价 = 能力收缩 |
| 2 | 高 | 缓存可见化：`ProjectionUsage` + `addUsage` 加 `cacheReadTokens / cacheWriteTokens`；`ExecutionBlock` 页脚展示 | `chatProjection.ts`、`ExecutionBlock.tsx` | 小；**先做 §五 的实测确认字段到底有没有** |
| 3 | 中 | 复核 runtime-context 那一项（已压成一版，见 `runtime-context.zh.md`），复测 token | `host/dasep-prompt.ts` | 已动过，只差复测 |
| 4 | 低（可选） | 接 `ctx.tokenMeter`（`tokenUsage` / `contextPressure` / `contextBreakdown`）做「上下文占用率」显示，替代自估 | host 或前端 | 需先验 host / 前端各自的取数路径 |
| 5 | 长期 | 长会话历史治理：先用好**已装配**的 compaction，再看要不要会话摘要 / 截断 | 配置 | — |
| — | ❌ 不做 | `deferLoading`（§三 已证不可行） | — | — |

---

## 九、待验项（落地前必须先量）

1. **缓存字段到底有没有**：同一会话**第二轮**的 usage 里看 `cacheRead`（首轮无效）。这决定 §八-2 是「补展示」还是「查链路」。
2. **运行期工具清单**：以 `request/header` 事件为准；别数源码（静态可数出 27+，运行期是 24）。
3. **多 preset 的 `select`**：新会话前切换的行为、插件重挂代价（二期再验）。
4. **砍 `pwsh` 的影响面**：`.workbuddy/*.py|mjs` 脚本链路是否仍有别的通道。

---

## 十、相关文档

- 自动推理档位（内核能力调研 · 方案 · 改动清单）：[`auto-reasoning-effort.zh.md`](./auto-reasoning-effort.zh.md)
- 运行时上下文替换（`dasep-prompt`）：[`runtime-context.zh.md`](./runtime-context.zh.md)
- 调用链「请求底座」实现：`src/components/chat/chain/chainEntries.ts`、`useChatSession.ts`
- host 插件挂载 / 装配链：`plugin.zh.md`
