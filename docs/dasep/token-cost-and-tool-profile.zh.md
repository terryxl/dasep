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
3. **同事给的 ① / ② 只能选 ①**：`deferLoading` 在我们这条链路上**今天不可能生效**（证据链见 §三，
   「方案 B」表述的机制更正见 §三.1）；且「Auto 用轻量工具 / high 加载全套」**必须改成按会话固定**，
   否则会把前缀缓存整段打掉（§七）。
4. **两档位是硬需求（定稿 §七.2）**：**轻量档 = 5 个核心工具 + `low`**；**强力档 = 完整 24 工具 + `high`/`max`**。
   两档共存 ⇒ **不用 preset `disabled`（会连强力档一起砍），走运行期 `restrict` 隐藏**；切档只破一次缓存。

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

```mermaid
pie showData
    title 单轮「你好」底座构成（session bffce16d）
    "工具 schema（24 个）" : 5371
    "系统提示" : 848
    "runtime-context" : 354
    "用户输入「你好」" : 2
```

> **单轮「你好」底座 = 6580 tok（实测 session `bffce16d`）· 单位 token · 字符→token ≈ 3.6:1**
> ⚠️ 6580 是分项按 3.6:1 反算后的合计（≈6575–6580）；与 usage 真值 **6559** 的差即取整误差。
> **真实用量只认 `assistant/message.data.usage`**，本图只用于看**构成比例**（哪一项是砍头）。
> 与 §四 的联动：`workflow` + `pwsh` + `subagent_fork` + `subagent` 合计 **8.5k 字符 ≈ 2.4k tok ≈ 底座 36%**，且不破缓存。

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

### 三.1 更正「方案 B」的表述：机制说反了（会误导实现）

同事那版把 `deferLoading` 描述成「**只在第一轮请求下发工具定义；后续 tool 循环回合不再重复携带完整
tools schema**」。**后半句是错的** —— LLM 协议是无状态的，**每个请求都必须自带工具声明**，契约原文写死：

> `LlmResolvedModelInfo.toolUpdate`：*"absent means **every request declares the complete current tool
> list**"*（`llm/llm/src/types.ts:418-419`）

`deferLoading` 真正动的是**声明位置**，不是「少发」：

1. 把 `deferLoading: true` 的工具**从顶层声明表摘出** —— `llm/llm/src/content.ts:398-408`
   （`addition-only` 分支：把不在 active 集合里的名字 `declarations.delete`）；
2. 这些工具改由**后续 developer 消息里的 `tool-addition` 块**激活 —— `llm/llm/src/types.ts:400-406`
   （*"the model reads a `tool-addition` block in a later developer message as activating a tool
   declared with `deferLoading`"*），且**首次 addition 之后才可用**（`content.ts:441-443` 的 `offered`
   集合：非延迟工具一开始就在 `offered` 里，延迟工具不在）。

⇒ 它的收益是两条，**都不是「不重发」**：
- ① **会话里从没用到的工具，其 schema 永不进上下文** —— 这才是它真省 token 的部分；
- ② **基线声明表逐字节稳定** ⇒ 不改写请求最前段 ⇒ **前缀缓存不被打断**
  （原文 *"so an added tool follows the cached history instead of rewriting the declaration list"*）。

所以「方案 B」**不是一条独立优化项**：它只是 §五「前缀缓存」的一个实现变体，且被本节的**三道门槛**
（工具定义级声明 + 路由 `toolUpdate` + pi-ai 硬抛）全部卡死。**已作为「❌ 不做」列在 §八 末行，不必单列。**

**顺带修一句风险清单**：那条「✅ 历史每轮必须重发 / ❌ system + 全套工具 schema 每轮全量重发是冗余」——
**冗余是真的，但成因与解法都要改**：无状态协议决定了**必须重发**，冗余**不能靠「不重发」解决**，只能靠
**(a) 少发**（§四 裁工具 / §二 砍 system）+ **(b) 重发但命中前缀缓存**（§五）。这也正是 §四、§五 排在
§八 前两位的原因。同事的「方案 A（前缀缓存）」在 §五 已有结论：runtime-context 是**按档位生成的常量**、
同档位内稳定，**本身不破坏前缀**；真正打断前缀的是**换档 / 换工具集**。

---

## 四、工具集瘦身：`disabled` 的落点在 preset，但两档位另有边界

- ✅ **正确落点 = `E:\Project\dasep\scripts\preset-dasep.yml`**（**我们的**文件）。工具插件就在它的
  `plugins:` 子列表里；开关写法照 `tool-ralph`：加一行 `disabled: true`。
  该文件由 `scripts/dev-all.js:43,243-244` 读取并写进 dasep profile，**dev-all 不会覆盖它**。
- ❌ **不要改 `~/.dasep/dsh/profiles/dasep/cordis.patch.yml`**：那是**生成物**，dev-all 每次重写
  `agent-default-model` / `agent-preset-registry` / `preset-dasep` / `insert` 四块，手改会被盖掉。
  （同事说的「修改 `cordis.patch.yml` 的 tool 配置」就是踩这个坑，口径要改。）
- **一期建议「先砍重家伙」而不是一口气砍到 5 个**：`workflow 3389` + `pwsh 3151` +
  `subagent_fork 1014` + `subagent 974` ≈ **8.5k 字符 ≈ 2.4k token ≈ 底座 36%**（占工具项 44%），
  且不动办公刚需（read / write / edit / glob / grep）。
  ⚠️ 砍 `pwsh` 会**直接废掉 `.workbuddy/*.py|mjs` 那套脚本能力** —— 「办公需不需要」得产品拍板。
- **两套 preset（办公精简 / 高级全套）技术上可做**：preset 注册表支持 `default` / `selectedDefault`
  （`preset/agent-preset-registry/src/index.ts:53-55`）以及 `@Remote('select')` 的**按 agent 切换**
  （L318-326，会往会话落 `agent-preset/selected` 事件）⇒ 但**有缓存代价，见 §七**。
- ⚠️ **与 §七.2「两档位共存」的边界（别做错）**：若轻量档 / 强力档要在**同一安装内共存**，
  **不能**用 `disabled: true` 永久砍 —— 那会把工具从强力档里也一起砍掉。两档位应改用
  **运行期 `restrict` 隐藏**（§七.1 的骨架）：隐藏 = 不进声明、**照样省底座**，且强力档可**恢复**。
  `disabled: true` 只留给「**任何档都不想要**」的能力（如 `tool-ralph`、`subagent-codex` 这类）。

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

## 七、与 Auto 档位联动（含动态工具集 §七.1 · 两档位定稿 §七.2）

同事的联动方案是「Auto / low → 轻量工具集；high / max → 加载完整工具集」。两处要改：

1. ❌ **不能按轮或按 effort 切工具集。** DSH 把「工具目录保持不变」当作缓存前提 ——
   `scripts/preset-dasep.yml:57` 的 plan-mode 文案原文："The tool catalog stays the same across modes
   **for request-cache stability**."；工具集变化会触发 `core/agent-loop/src/agent.ts:397` 的
   `toolsChanged`，对**未声明 `toolUpdate`** 的路由就意味着**每轮重新全量声明**，而工具声明位于请求最前段
   ⇒ 前缀缓存从最前段就废掉。**省下的 2k token，换来丢掉几万 token 的缓存命中，纯亏。**
   切换只能发生在**新会话开始之前**（或按会话档位固定）；唯一例外是 §七.1 的「**单调升级**」——
   它只在升级那一刻破一次缓存，**不是每轮**，与这里的结论不冲突（这里的算法针对的是「每轮重算」）。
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

### 七.1 动态工具集：怎么实现、怎么判断（「按需加载」的正解）

「默认轻量集 + 高级模式按需加载完整集」——**方向对，但「按需」有两种截然不同的实现，代价差一个量级**，
必须先选形态：

| 形态 | 判定时机 | 省 token | 破前缀缓存 | 判定容错要求 | 体验风险 |
|---|---|---|---|---|---|
| **S · 会话级固定**（一期基线） | `agent/created` 定一次 | ✅ 全程 | ❌ **不破**（会话内工具目录恒定） | 低（选错=整场不对） | 中 |
| **D · 单调升级**（动态版，推荐） | 每个 **turn** 判一次；命中即升、**只升不降** | ✅ 升级前那些轮 | ⚠️ 只在**升级那一刻破 1 次** | 中 | 低（单向棘轮） |
| **P · 每轮重算（双向）** | 每个 **step** 重算 | ✅ 波动 | ❌ **每次请求都破** | 高 | 高（工具时有时无，抖） |

- **P 直接排除**：§七-1 的账就是针对它算的 —— 每轮变一次 = 每轮 miss，还让模型看到工具集抖动。
- **D 才是「动态」的合理形态**：light→full 做成**单向棘轮**，一次会话最多付一次缓存重建代价。
- **S 最稳**：即 §四 的静态裁剪，只是把「切哪一档」交给人/入口选。

**怎么判断「用户需要什么工具」（关键在判据顺序 + 兜底方向）：**

1. **输入 = 该 turn 的「第一条用户文本」**（不是历史，更不是 tool result 轮）。
   ⚠️ 一个 turn 含多个 step（工具往返），判定**只在 turn 首步做**、后续 step **沿用** ——
   否则 tool result 轮拿到空文本会误判回 light。
2. **判据优先级：是否需要「外部能力」＞ 文本长度 ＞ 关键词**（命中即「升档」）：
   - **命令行**信号（运行 / 执行 / 跑一下 / 脚本 / python / node / pnpm / git / 编译 / 构建）→ 要 `pwsh`、`bash`；
   - **联网**信号（URL、域名、搜索 / 查一下网上 / 最新 / 新闻）→ 要 `web_search`、`web_fetch`；
   - **并行**信号（同时 / 分别 / 并行 / 交叉对比 N 个）→ 要 `subagent*`；
   - **编排**信号（工作流 / 多步骤 / 自动跑完 / 循环直到）→ 要 `workflow`；
   - **反信号**（润色 / 摘要 / 翻译 / 改写 / 简单问答，**且无路径、无命令动词**）→ 可保持 light。
3. **判定方向偏保守：宁升不降**：工具**缺**了 = 任务直接失败 / 重试 / 体验崩；工具**多**了 = 只是多花 token。
   ⇒ 凡有「外部能力」嫌疑的**先升档**，别赌。
   ⚠️ 要区分「**判定的保守性**」与「**默认给哪档**」：判定偏升；但默认档由产品定 ——
   本产品**默认轻量档**（§七.2），因此轻量档必须配一条**明确的升级通道**，否则会「静默缺能力」。
4. **纯函数放 `dasep-common`**（`selectToolProfile(text) → { profile, reasons }`），便于单测 + 前端复用做提示。
5. ❌ **不用主模型当分类器**（同事方案 2）：每轮多一次 LLM 调用，与「省 token」的目标直接对冲。

**落在哪（复用现成骨架，不重造）：**

- 这套**执行段已经有了**：`dasep-plugins/asset-authorization/dasep-skill-guard/src/sections/tool-hiding.ts`
  —— `agent.ctx.tools.restrict({ deny })` + 幂等（`sameSet`）+ 失败降级为硬拒 + `tools/change` 补挂 +
  切档重算 + `agent/disposed` 清理，全都在。它现在的判定源是**沙箱档位**（`hiddenToolNames(matrix, mode, names)`）。
- 动态版 = **给它加一个 profile 维度**：
  - `desiredFor()` 从 `hiddenToolNames(matrix, mode, names)` 改成再**并上** `hiddenByProfile(profile, names)`；
  - 新增触发源 **`agent/pre-step`**（拿本轮用户文本 → 判定 → 单调合并进 agent 状态 → `sync`）；
  - agent 状态里加 `profile`，**只升不降**（新会话才重置）。
- ⚠️ 三个坑（**都必须先验/兜住**）：
  1. **`agent/pre-step` 与 assembly 的先后**（⚠️ **2026-10-16 实测已推翻原假设，见 §七.2.2**）：
     原判「顺序不保证 ⇒ 退回 S 形态」**过于悲观**。实测顺序是**确定的**：`preStep()` 里
     `systemPrompt.assemble()`（此刻经 tools provider 采集 wireSchemas）**先于**
     `agent/pre-step` 瀑布执行 ⇒ restrict 必然赶不上本轮装配。但结论不是退回 S，
     而是**补一层 `system-prompt/assemble` 裁剪**（§七.2.2），D 形态照样成立。
  2. **`hide` 是不可发现（模型看不见 ⇒ 不会去尝试）** ⇒ 藏太狠会「静默缺能力」。所以
     **「可能临时需要」的用 `deny` + 升级提示**（保留可发现性），只有「确定整场不用」的才 `hide`。
     升级信号可复用已有的 **deny + resume 注入**形态（批「已升级，请重发」）。
  3. **`restrict` 对未注册名直接抛** ⇒ 隐藏集**必须与 `ctx.tools.schemas(agent)` 求交集**（现成代码已这么干）。

**与 effort 的关系别搞混**：工具集与 effort 是**两个独立旋钮**（§七-2：effort 只影响输出/思考 token，
省不到底座）。产品层可以打包成「Auto = light profile + low effort」给人看，但**引擎层别把二者绑死**。

### 七.2 两个必做档位（定稿口径：档位 = 工具集 + effort 的原子预设）

产品必须落这两档；实现上它们是**一个「档位」同时设两个旋钮**，不是两个独立开关各拨：

| 档位（用户可见） | 工具集 | `reasoningEffort` | 定位 | 主要省的是 |
|---|---|---|---|---|
| **轻量档（Auto / Low）** | 精简集：`read` / `write` / `edit` / `glob` / `grep`（可按产品补 `skill` / `read_image`） | `low` | 普通办公问答、读写文件、润色 / 摘要 | **输入底座**（工具集变小） |
| **强力档（High / Max）** | 完整 24 工具（含 `workflow` / `subagent*` / `pwsh` / `web_*`） | `high` 或 `max` | 复杂文档分析、多文件交叉、多步编排 | 不省（换的是能力与质量） |

**四条口径写死（否则口径必漂）：**

1. **两档省的不是同一笔钱**：轻量档省的是**输入底座**，靠的是**工具集变小**；`low` effort 省的是**输出 / 思考**。
   ⇒ UI 文案**不要**写「low 省底座」（§七-2 已证伪），只写「回答更快 / 更省额度」。
2. **档位 = 原子预设**：切档时**同时**设「工具集 + effort」，避免出现「light 工具 + max effort」这种自相矛盾组合。
   高级面板允许**事后单独覆盖 effort**（口径照 [`auto-reasoning-effort.zh.md`](./auto-reasoning-effort.zh.md) 的
   「Auto 默认 + 手动覆盖」，**手动优先**）。
3. **切档的缓存代价 = 破一次**：档内工具目录恒定 ⇒ 不破缓存；切档那一次破（工具声明在请求最前段）。
   ⇒ **绝不能每轮在两档间来回跳**（§七-1）；只能用 §七.1 的 **S（会话级锁定）** 或 **D（单调升级）**。
4. **Auto 的语义**：Auto = 由 §七.1 的 `selectToolProfile()` **自动选档**的入口 —— 默认 **轻量档**；
   命中「外部能力」信号（命令行 / 联网 / 并行 / 编排）⇒ 走 **强力档**，且**单调升级、同会话不降回**。
   用户**手动选档优先于** Auto 判定（手动入口 = 模型弹层「思考强度」子菜单，
   优先级链与映射表见 **§七.2.1**）。
5. **沙箱档位 pin（2026-10-19）**：`config/permission-matrix.json` 的 `toolProfile.byMode`
   可把某个沙箱档**钉死**成 `light` / `strong`，值 `auto` 才走文本信号判定。
   当前配置：`danger-full-access → strong`，另两档 → `auto`。
   ⚠️ 这不是锦上添花：**工具可见性（light/strong）与可调性（`policy.tools`）是两条正交的轴**——
   矩阵里 `shell: allow` 只表示「允许调」，light 档却把 shell **从 wire 里摘掉了**。
   删文件只能走 shell（harness 的 fs 工具集**没有 delete**），所以这条 pin 是「完全控制档能删文件」
   的**必要条件**。策略归矩阵、不得在 host 代码里硬编码 `if (mode === 'danger-full-access')`。

**入口与落点：**

- 前端：输入框旁模式开关 / 设置页 → 切档时**同时下两笔**（effort 走 `session/selectModel`，工具集走 `restrict`）。
- 引擎：工具集复用 `tool-hiding.ts` 的骨架（§七.1）；effort 走既有 `agent-default-model` / `session/selectModel`。
- 判定纯函数：`selectToolProfile(text)` 放 `dasep-common`。
- ⚠️ 前置仍卡在 §九-5 / 九-6（缓存命中率 + `pre-step` ↔ assembly 顺序）：顺序不成立时，
  Auto 降级为**首轮判定一次并锁定**（即 S 形态），两档照样成立。

### 七.2.1 档位真源与优先级：**手动思考强度 > 升级信号 > Auto 动态判定**

用户拍板（2026-10-16）：模型弹层里的「思考强度」子菜单**直接对应工具档**，优先级最高；
没设置才走动态。⇒ 三层优先级从高到低：

1. **手动思考强度**（模型弹层子菜单，如 GLM-5.3-Flash 的 低 / 高 / 极致）⇒ 直接映射工具档，
   随 `session/selectModel` 落会话级，**本会话锁定**；
2. **升级信号**（§七.3 的 ①运行时行为 / ②`escalate` 工具）⇒ 只在「没设置」时生效，**只升不降**；
3. **Auto 动态判定**（`selectToolProfile(text)` 关键词，两档：命中外部能力信号 ⇒ 强力，否则轻量）⇒ 兜底。

**映射表（按 effort 原始 id 分桶，不按 UI 文案 —— 各模型词表不一样）：**

| effort 原始 id | 工具档 |
|---|---|
| `off` / `minimal` / `low` / `medium` | **轻量档**（read/write/edit/glob/grep 五件套） |
| `high` / `xhigh` / `max` | **强力档**（完整 24 工具） |

（例：GLM-5.3-Flash 只有 低/高/极致 ⇒ 低→轻量、高/极致→强力。词表真源 =
`services/types.ts:32-35` 的 `reasoning.efforts`，子菜单**只渲染该模型声明了的档**；
模型没有 `reasoning` ⇒ 不显示子菜单，也就永远走动态。）

### 七.2.2 裁剪落点与实现现状（2026-10-16 实测）

**裁剪必须双落点，缺一必漏裁：**

| 落点 | 作用 | 生效范围 |
|---|---|---|
| `agent/pre-step` → `agent.ctx.tools.restrict({ deny })` | 持久隐藏（vendor 规范做法，影响 `view().visible` 的所有消费方） | 从**下一步 / 下一轮**起 |
| `system-prompt/assemble` → 改写 `assembly.tools` | 改掉本轮请求的 wire 工具清单（**补 restrict 赶不上的那一步**） | **本步立即** |

**为什么必须补第二刀**：`core/agent-loop/src/agent.ts#preStep` 的顺序是
`inbox.claim → systemPrompt.assemble()`（此刻经 `ctx.systemPrompt.tools(...)` 采集 wireSchemas）
**→ 才派发 `agent/pre-step` 瀑布**；请求用的是 `assembly.tools` 这份快照
（`step()` 里 `buildRequest(config, preparedCall, assembly.tools, …)`）。
⇒ **档位刚生效的那一步**（会话第一轮、light↔strong 切换轮）请求**仍带全量工具**。
「你好」这类单步回合 = 整回合只有那一步 ⇒ 实测看到「工具 24 个、定义 5.4k tok」。

**⚠️ 只做第一刀的后果（实测踩过）**：请求里看得见 24 个、执行时 19 个被 deny
⇒ 模型被矛盾清单骗进死循环（反复试被拒的 `pwsh` / `web_search` / `workflow`），
一直到 `loop-breaker` 的 `TURN_CALL_LIMIT=50` 硬上限才停（表现：转很久才停）。
**铁律：看得见的工具集 == 能调用的工具集。**

**三个不裁 / 不碰：**

1. `run_code`（PTC 呈现传输）：vendor 的 `restrict()` 也**禁止点名**它；且 `ptc` 模式下
   wire schemas **只有它一个**（`core/tools/src/index.ts#wireSchemas`）⇒ 裁掉 = 空工具集；
2. 云端 MCP 工具：永远不在 `hiddenByUs` 里，权限走 `dasep-skill-guard` / 审批，与本逻辑正交；
3. 没有 `name` 的项：原样保留，不误删。

**not-found 兜底契约**（host 与前端共引 `src/lib/toolNotFound.ts`）：
`NOT_FOUND_SENTINEL` / `USER_BANNER_TEXT` / `MAX_CONSECUTIVE_NOT_FOUND = 3` /
`stripSentinel` / `isToolNotFoundResult` / `ToolNotFoundCounter`。
连续 3 次命中 ⇒ host 改用「停止调工具、直接自然语言回答」语气；前端顶部 Toaster 弹一次
banner（5s 自动关），底层 `log.debug` 记模型试图调用的不可用工具名。
⚠️ 与 `dasep-plugins/.../dasep-skill-guard/src/sections/loop-breaker.ts` **职责正交**：
后者在 host 进程做「通用循环断路」（周期循环检测 + 单回合 50 次硬上限，**不弹 banner**）；
我们的前端计数器只是它的**窄镜像**（只盯 not-found 哨兵、只驱动 banner，阈值 3 ≪ 50）。

**部署注意**：`dasep-auto-tool-profile` 挂在 `host/dasep-frontend.patch.yml` 的 insert 块，
**不在 dsh-hmr 监听列表** ⇒ 改完**必须重启 DSH** 才生效（热更新不会重载它）。

**⚠️ 与 §七.2.1.1 的差距（用户 2026-10-16 口径，实现以此为准）：**
§七.2.1.1 写的「auto 时由 host 在 `agent/request` 覆盖 effort」**已作废** —— effort
是否下发、发哪一档，**只认「添加模型时落盘的能力」**，由前端读目录后随请求下发；
**host 侧一律不下发 effort**（拿不到已保存能力 = 不支持 = 一个字都不发）。
⇒ 今天 effort 与工具档是**两条独立轴**（§七.2.1 的「effort id → 工具档」映射**尚未实现**，
`config.yml` 无 `mode` 键且前端无写入口 ⇒ host 恒为 auto）。

### 七.2.2 裁剪落点与实现现状（2026-10-16 实测）

**裁剪必须双落点，缺一必漏裁：**

| 落点 | 作用 | 生效范围 |
|---|---|---|
| `agent/pre-step` → `agent.ctx.tools.restrict({ deny })` | 持久隐藏（vendor 规范做法，影响 `view().visible` 的所有消费方） | 从**下一步 / 下一轮**起 |
| `system-prompt/assemble` → 改写 `assembly.tools` | 改掉本轮请求的 wire 工具清单（**补 restrict 赶不上的那一步**） | **本步立即** |

**为什么必须补第二刀**：`core/agent-loop/src/agent.ts#preStep` 的顺序是
`inbox.claim → systemPrompt.assemble()`（此刻经 `ctx.systemPrompt.tools(...)` 采集 wireSchemas）
**→ 才派发 `agent/pre-step` 瀑布**；请求用的是 `assembly.tools` 这份快照
（`step()` 里 `buildRequest(config, preparedCall, assembly.tools, …)`）。
⇒ **档位刚生效的那一步**（会话第一轮、light↔strong 切换轮）请求**仍带全量工具**。
「你好」这类单步回合 = 整回合只有那一步 ⇒ 实测看到「工具 24 个」。

**⚠️ 只做第一刀的后果（实测踩过）**：请求里看得见 24 个、执行时 19 个被 deny
⇒ 模型被矛盾清单骗进死循环（反复试被拒的 `pwsh` / `web_search` / `workflow`），
一直到 `loop-breaker` 的 `TURN_CALL_LIMIT=50` 硬上限才停（表现：转很久才停）。
**铁律：看得见的工具集 == 能调用的工具集。**

**三个不裁 / 不碰：**

1. `run_code`（PTC 呈现传输）：vendor 的 `restrict()` 也**禁止点名**它；且 `ptc` 模式下
   wire schemas **只有它一个**（`core/tools/src/index.ts#wireSchemas`）⇒ 裁掉 = 空工具集；
2. 云端 MCP 工具：永远不在 `hiddenByUs` 里，权限走 `dasep-skill-guard` / 审批，与本逻辑正交；
3. 没有 `name` 的项：原样保留，不误删。

**not-found 兜底契约**（host 与前端共引 `src/lib/toolNotFound.ts`）：
`NOT_FOUND_SENTINEL` / `USER_BANNER_TEXT` / `MAX_CONSECUTIVE_NOT_FOUND = 3` /
`stripSentinel` / `isToolNotFoundResult` / `ToolNotFoundCounter`。
连续 3 次命中 ⇒ host 改用「停止调工具、直接自然语言回答」语气；前端顶部 Toaster 弹一次
banner（5s 自动关），底层 `log.debug` 记模型试图调用的不可用工具名。
⚠️ 与 `dasep-plugins/.../dasep-skill-guard/src/sections/loop-breaker.ts` **职责正交**：
后者在 host 进程做「通用循环断路」（周期循环检测 + 单回合 50 次硬上限，**不弹 banner**）；
我们的前端计数器只是它的**窄镜像**（只盯 not-found 哨兵、只驱动 banner，阈值 3 ≪ 50）。

**部署注意**：`dasep-auto-tool-profile` 挂在 `host/dasep-frontend.patch.yml` 的 insert 块，
**不在 dsh-hmr 监听列表** ⇒ 改完**必须重启 DSH** 才生效（热更新不会重载它）。

**⚠️ 与 §七.2.1.1 的差距（用户 2026-10-16 口径，实现以此为准）：**
§七.2.1.1 写的「auto 时由 host 在 `agent/request` 覆盖 effort」**已作废**——
effort 是否下发、发哪一档，**只认「添加模型时落盘的能力」**（`reasoningEfforts` /
route 级 `reasoning`=defaultEffort），由前端读目录后随请求下发；
**host 侧一律不下发 effort**（拿不到已保存能力 = 不支持 = 一个字都不发）。
理由：vendor `llm/src/index.ts#resolveCallWithInfo` 对「传了不支持的 effort」是
**硬抛** `UNSUPPORTED_REASONING_EFFORT`（整轮失败，不是降级）⇒ 宁可不发，不能猜。
⇒ 今天 effort 与工具档是**两条独立轴**（§七.2.1 的「effort id → 工具档」映射**尚未实现**）。

**三个实现要点（都是现状缺口，不是现成的）：**

1. **弹层还没有这个子菜单**：`ModelPicker.tsx` 现状只读显示 effort（L82 / L164），
   选模型时自动填 `defaultEffort`（L153-155）。目标 UI = 截图设计：模型行 → 「思考强度」子菜单，
   选项按 `reasoning.efforts` 动态渲染；顺带把 `低/中 → 轻量`、`高/极致 → 强力` 的对应关系
   在 UI 上用一句话点明（「强度同时决定可用工具范围」）。
2. **「没设置」这个状态今天不存在**：现在选模型**必写** effort ⇒ 必须在我们这边记录
   `mode: 'auto' | 'manual'`（持久化落 `config.yml` 的 `defaultModel.mode`，`modelStore.ts`
   仅作 UI 即时镜像；详见 §七.2.1.1）。
   ⚠️ `'auto'` **不能**下发给 DSH（塞进 `session/selectModel` 会抛错，
   见 [`auto-reasoning-effort.zh.md`](./auto-reasoning-effort.zh.md)）—— DSH 侧永远保留一个
   合法档位，`auto` 时由 host 侧按动态判定结果覆盖 `agent/request`。
3. **手动改强度 = 显式用户动作**，切换只发生在用户点选那一刻 ⇒ 工具档同样会话级锁定、
   切一次破一次缓存，符合 §七.2-3 的约束，**不会**出现每轮来回跳。

#### 七.2.1.1 存储落点：DSH 原生能力 vs 我们的 config.yml

**结论先说**：reasoning_effort（思考强度）**DSH 原生支持存储**，直接存他那；窗口大小
（contextWindow）DSH 也支持，但只在**模型定义层**（全局），**每会话无法覆盖**；**唯一必须进
我们 `config.yml` 的，是 `mode: auto|manual` 标志**（DSH 无该概念，用户口径：config.yml 只放
「当前默认选中使用的模型」这一条记录）。

**DSH 侧原生存储（已核实，可直接用）：**

| 数据 | DSH 落点 | 证据 |
|---|---|---|
| 默认模型 `provider` / `model` | `agent-default-model` 配置的 `provider` / `model`（`volatile`，经 `configEditor.edit` 落 profile patch） | `core/agent-default-model/src/index.ts:51-55, 82-94` |
| 思考强度 `reasoningEffort` | 同上 `reasoningEffort: z.string().volatile()`；`session/selectModel` 也带 `reasoningEffort` 并后台持久化为全局默认 | `index.ts:30, 54, 82-94`；`useModelCatalog.ts:264` 注释 |
| 窗口大小 `contextWindow` | `llm-pi-ai` 模型定义字段（`config.ts:305` `z.number().step(1).min(1)`），来源 `entry ?? base ?? request.default`（**全局 / 模型级，非每会话**） | `catalog.ts:901-926` |
| 最大输出 `maxTokens` | 同上，模型定义层 | `config.ts` `modelFields` |

**DSH 没有的槽位（→ 我们的 `config.yml`）：**

- **`mode: auto|manual`**（「他没设置 → 走动态」这个状态）。DSH 的 `selectModel` 必须给
  **具体** effort 或 undefined（= provider 默认），**没有 `auto`**。⇒ `auto` 时我们不往 DSH
  钉具体档位，由 host 在 `agent/request` 按 `selectToolProfile` 动态覆盖；`mode` 标志本身必须存我们这边。
- **每会话窗口大小覆盖**：`ModelSelection` / `selectModel` 不携带 `contextWindow`，DSH 只在
  模型定义层认。若产品要做「每次选模型时临时改窗口」，无原生槽位 → 覆盖值存 `config.yml`；
  若只是展示模型能力，读 catalog 即可、不存储。

**`config.yml` 的角色（DSH 不支持项的兜底落点，不是唯一用途）：**

- 新增顶层键 `defaultModel`，存一条当前默认选择记录：

  ```yaml
  defaultModel:
    provider: deepseek-official
    model: deepseek-v4-pro
    reasoningEffort: high      # 手动选了就写具体档；auto 下省略此键
    mode: manual               # auto | manual
  ```

- 它与 DSH `agent-default-model` 的关系：**DSH 存「具体档位值」，config.yml 存「我们这边的
  auto/manual 元状态 + 当前选择镜像」**。手动选 → 两边同时写（DSH 写具体 effort，config.yml
  写 `mode: manual` + 镜像）；`auto` → DSH 不钉档（保留 provider 默认），config.yml 写 `mode: auto`。
- 读通道复用现有 config 桥（`host/dasep-config.ts` / `host/dasep-config-file.ts`，与
  `defaultWorkspace` / `taskGate` / `defaultPermission` 同文件同桥）；前端读法对齐 `useSessionPermission` 那类 hook。

**一个要避免的坑**：`src/store/modelStore.ts` 现在把「当前模型」存 **localStorage**（浏览器级，
非 config.yml）。若按用户口径把 config.yml 作「当前默认模型」真源，需把写入点从 localStorage
切到 config 桥（或双写、以 config.yml 为准）；localStorage 那份保留作 UI 即时镜像即可。

### 七.3 升级通道（A/B 取舍）：A 必做，B 要做，但检测器要换

A / B 不是二选一 —— **B = A + 一个检测器**。所以正确的问法是「检测器怎么选」，而不是「要不要自动」。
但在选之前，必须先认清一件事：

> ⚠️ **轻量档下重工具是「隐藏」的 ⇒ 模型连试都试不了 ⇒ 漏检 = 硬失败**（不是优雅降级）。
> 所以「**有没有升级出口**」比「判得准不准」更要紧。

**三条升级信号（**都不额外调 LLM**），按可靠度排序：**

| # | 信号 | 判据 | 成本 | 可靠度 |
|---|---|---|---|---|
| ① | **运行时行为**（推荐主力） | 本轮已发生 N 次 tool 调用 / 已读 ≥K 个文件 / 出现反复读取 → 升档 | 0 | **高**（是事实，不是猜） |
| ② | **模型自请求**（漏检兜底） | 轻量档 system 放一行**能力目录**（~50 tok）+ 一个极小的 `escalate` 工具（~120 tok）；模型判断需要时自己请求升档 → 升档并 resume | ≈170 tok 常驻 | **高**（它就是那个读懂任务的模型） |
| ③ | 用户消息关键词 | 正则匹配「对比 / 校验 / 逐条 / 编排 / 子任务」 | 0 | 低（漏检、误检都多） |

- ❌ **别用「额外一次 LLM 分类」**（同事方案 3）：每轮多一次调用，与本轮目标（省 token）**直接对冲**，而且它也判错。
- **① 正好覆盖同事说的「复杂度在对话中才暴露」**：最贴合场景，且**不需要读懂文本**。
- **② 是漏检的唯一兜底**：只有它能在「模型自己发现能力不够」时救回来；花 ~170 tok 常驻、换掉 5.4k schema，仍是净赚。
- ③ 只能当可选补充，**别当主力**（正则读不懂「读一下 111.txt」之后那句的复杂度跃升）。

**落地顺序（这也回答了 A / B）：**

1. **先做 A**：默认轻量 + 一键深度模式 + 档位可视化 + 代价提示 —— 无待验依赖、零误判风险，可立即上线；
2. **再加 ①**（运行时行为单向升档）—— 收益最大、实现最简；
3. **再看要不要 ②**（能力目录 + `escalate`）；③ 可选。

**三条不可退让的约束**：① **单向，只升不降**（同事理由成立：降级会让长任务中途崩）；
② **升级必须可见**（提示「已切深度模式（本次会话）」+ 可一键退回，下一轮生效）；
③ **UI 常显当前档位与代价**（同事的体验细节要落成硬需求，不是可选项）。

---

## 八、改动清单（按 ROI 排序）

| # | 优先级 | 动作 | 落点 | 风险 |
|---|---|---|---|---|
| 1 | **最高** | 工具集瘦身落地：**两档位共存 ⇒ 走运行期 `restrict` 隐藏**（轻量档只留 5 个，§七.2）；**仅「任何档都不要」**的能力才在 `tool-*` 行加 `disabled: true`（如 `tool-ralph`） | `dasep-skill-guard`（restrict）/ `scripts/preset-dasep.yml`（disabled） | 低代码、可回滚、**档内不破缓存**；⚠️ `disabled` 是**永久**收缩，别拿它做两档位 |
| 2 | 高 | 缓存可见化：`ProjectionUsage` + `addUsage` 加 `cacheReadTokens / cacheWriteTokens`；`ExecutionBlock` 页脚展示 | `chatProjection.ts`、`ExecutionBlock.tsx` | 小；**先做 §五 的实测确认字段到底有没有** |
| 3 | 中 | 复核 runtime-context 那一项（已压成一版，见 `runtime-context.zh.md`），复测 token | `host/dasep-prompt.ts` | 已动过，只差复测 |
| 4 | 低（可选） | 接 `ctx.tokenMeter`（`tokenUsage` / `contextPressure` / `contextBreakdown`）做「上下文占用率」显示，替代自估 | host 或前端 | 需先验 host / 前端各自的取数路径 |
| 5 | 长期 | 长会话历史治理：先用好**已装配**的 compaction，再看要不要会话摘要 / 截断 | 配置 | — |
| 6 | 中（**动态版**） | 工具档位按用户问题动态定：`selectToolProfile(text)` 纯函数（放 `dasep-common`）+ 在 `tool-hiding.ts` 上加 profile 维度与 `agent/pre-step` 触发，**走「单调升级」形态**（§七.1；**两档定稿口径 = §七.2**） | `dasep-common`、`dasep-skill-guard/src/sections/tool-hiding.ts` | **先验 `pre-step` ↔ assembly 顺序**（不保证就退回会话级 S）；`hide` 不可发现，升降优先用 deny+提示 |
| 7 | 中（**升级通道**） | 单向升档：先做 **① 运行时行为**（tool 调用数 / 已读文件数阈值）自动升档；**② 能力目录 + 极小 `escalate` 工具**作漏检兜底；**只升不降 + 升级可见 + 可一键退回**（§七.3） | `dasep-skill-guard` / `host/dasep-tools.ts` / 前端档位提示 | ② 常驻 ~170 tok；每次升级破一次缓存 |
| 8 | 中（**UI**） | 模型弹层加「思考强度」子菜单（按 `reasoning.efforts` 动态渲染）+ `modelStore` 加 `mode: 'auto'\|'manual'` 标志；手动强度 ⇒ 工具档（§七.2.1 映射表） | `ModelPicker.tsx`、`store/modelStore.ts`、`useModelCatalog.ts#select` | `'auto'` 不能下发 DSH；现状「选模型必写 effort」要先拆掉 |
| — | ❌ 不做 | `deferLoading` / 「方案 B 延迟加载」（§三 + §三.1 已证不可行：无配置注入路径 · 我们的 `deepseek-v4-pro` 未声明 `toolUpdate` · pi-ai 遇 deferred 工具硬抛；且它只是缓存变体、非独立项） | — | — |

---

## 九、待验项（落地前必须先量）

1. **缓存字段到底有没有**：同一会话**第二轮**的 usage 里看 `cacheRead`（首轮无效）。这决定 §八-2 是「补展示」还是「查链路」。
2. **运行期工具清单**：以 `request/header` 事件为准；别数源码（静态可数出 27+，运行期是 24）。
3. **多 preset 的 `select`**：新会话前切换的行为、插件重挂代价（二期再验）。
4. **砍 `pwsh` 的影响面**：`.workbuddy/*.py|mjs` 脚本链路是否仍有别的通道。
5. **缓存命中率到底多高**（**决定「动态」是否划算**）：若同会话第二轮 cacheRead 占比很高 ⇒ 每轮切工具集就是**净亏**，
   只能走 S / D；若基本不命中 ⇒ 动态裁剪是纯赚。**这条是所有动态方案的开关。**
6. **`agent/pre-step` 与 assembly 的先后**（动态版的硬前提）：在 `pre-step` 里 `restrict` 后，
   本轮 tool 清单**是否**已变（拿 `request/header` 事件核对）。不成立 ⇒ 动态降级为会话级。

---

## 十、相关文档

- 自动推理档位（内核能力调研 · 方案 · 改动清单）：[`auto-reasoning-effort.zh.md`](./auto-reasoning-effort.zh.md)
- 运行时上下文替换（`dasep-prompt`）：[`runtime-context.zh.md`](./runtime-context.zh.md)
- 调用链「请求底座」实现：`src/components/chat/chain/chainEntries.ts`、`useChatSession.ts`
- host 插件挂载 / 装配链：`plugin.zh.md`
