# DASEP 业务审核与人工介入（HITL）方案：调研 × 设计 × 落地

> **✅ 复核已完成并已合并进本文**（2026-10-14，基于 vendor DSH **v0.1.7-rc.2** 源码逐条对读）。
> 复核发现 **2 处重要勘误**与 **4 处重要遗漏**，均已直接写入对应章节，**不再单独成文**：
> - **勘误 ①**：审批**只能发生在开启的回合内** ⇒ 长时/跨会话审批必须走「单据 + 重放」双轨 → 见 §1.5 限制 C、§3.10。
> - **勘误 ②**：**子 agent 的审批被 vendor 钉死为 `never`** ⇒ ask 不会冒泡 → 见 §1.5 限制 D、§3.11、B12。
> - **遗漏 ①**：`agent/pre-step` 是被低估的第三个接缝 → §3.6.2。
> - **遗漏 ②**：并行工具调用会让**多个 ask 同时到达**（UI 心智要改）→ §3.6.1、B4b/B4c。
> - **遗漏 ③**：`post-execute` **不能**做人批（只有 accept/block）→ §3.4.1。
> - **遗漏 ④**：vendor 自带 **Auto review**（模型即审核员）现成参考实现 → §3.12、B14。
>
> **状态**：调研 + 复核完成（2026-10-14）。本文是**结论文档 + 设计方案**，不含代码改动。
>
> **➡️ 施工单在 [`business-approval-rollout.zh.md`](./business-approval-rollout.zh.md)（v3 · 2026-10-15 重写）**：口径收敛为**只做云的「两侧」** ——
> **A 段 · 出站前置**（识别 → 判定 → 建单落盘 → 挂起 → 单据就绪）与 **C 段 · 入站后置**（结果归一 → 状态机 → 通过则恢复执行 / 驳回则终止 → 界面反馈 → 启动对账）。
> **中间的 B 段（上行 → 云裁决 → 下行）本期不写实现**，由「单据表本身就是上行 payload」+「唯一收口函数 `applyDecision`」两个接缝顶住。
> v3 **删掉了 v2 里"为未接的云预留"的三样东西**（`TicketDecisionSource` 抽象 / 上行 envelope mock / 独立审计条目），并把**策略引擎从 P1 降为 P2** —— 「哪些要审」本期用**一张本地名单**（mock 数据）即够。
> 判据（本版灵魂）：**写之前先指认调用方，指不出来就不写。**
>
> v2/v3 共同**校正了本文 §1.4 的现状盘点**（**B0 `callId` 透传与 P1-C 卡片内嵌审批均已落地**；策略引擎/审核单/审计仍为空；`AssetRef`、主体层级在代码中不存在），并给出**三条关键实测**：① `tools/pre-execute` 的决策词表只有 `allow/deny/cancel/ask`（**无 defer**）；② `ask` 是**内存 Promise + 120s 超时**（跨重启必死）；③ **技能本身就是一个工具**（`name==='skill'`）⇒ **工具/技能/连接器三类被审对象全部收敛到同一个闸门**，无需分别造接缝。
> 本文保留为**机制与设计依据**（§1.5 限制 C、§3.10、§3.13 的「单据 + 重放」正是 v3 的 A/C 两段），**落地顺序以 rollout 为准**；**落点分工见** [`business-approval-layout.zh.md`](./business-approval-layout.zh.md)。
> **2026-10-14 二次补充**（用户明确追加的三条硬约束，已并入正文）：① **审批会跨天 / 关机 / 重启** ⇒ 单据必须**持久化**，轨 2 从「可选」升为「必需」→ §3.13；② 审核对象**含提示词 / 技能 / 连接器**等**资产**（不止动作）→ §1.6；③ **商户 / 级别（租户·部门·用户）** 多级策略与审核人解析 → §3.14。
>
> **★ 范围界定（最重要的一条，别混）**：
> - **本文讲的是「业务审核」** —— 对象是**业务系统里的一次业务操作**，例如「在订单业务系统导出当天订单」「调 CRM 把客户名单拉出来」「给客户群发短信」。它的判据是**业务合规**（谁有权、金额多大、是否超范围）。
> - **本文不讲「本地文件 / 命令的授权」** —— 那是**系统权限**（本地读写文件、执行 shell、访问目录），归 [`permission-model.zh.md`](./permission-model.zh.md)（三档档位 + 沙箱围栏）。**两者是完全不同的东西**：一个管「模型能不能动我的电脑」，一个管「模型能不能替我在业务系统里干这件事」。
> - **本文也不讲「资产能不能用」** —— 那是**资产授权**（`dasep-rbac` 的 `can()` / 授权关系），归 `plugin.zh.md` §8。**「授权 ≠ 审核」**（L-7）：有授权 = 能用；需审核 = **每次用还要人点头**。本文只管后者。
>
> **对应架构**：[`plugin.zh.md`](./plugin.zh.md) §1.8（HITL 四层粒度 × 五动作）、§2.6 第 22 项（`dasep-approval` 审核中心）、§8（`dasep-rbac` 主体层级与 `AssetRef`）、§7（业务权限合流）。
>
> **相关文档**：[`permission-model.zh.md`](./permission-model.zh.md) §7（五源合流）、[`model-output-presentation-gap.zh.md`](./model-output-presentation-gap.zh.md)（过程展示与 P1-C 审批挂卡片）、[`tools-api.zh.md`](./tools-api.zh.md)、[`dsh-chat-resilience.zh.md`](./dsh-chat-resilience.zh.md)、[`plugin.zh.md`](./plugin.zh.md) §8/§11（`asset-authorization` / `asset-market`）。

---

## 〇、一句话结论

**我们不需要新造轮子，也不需要碰 vendor 的循环。** vendor（`vendor/deepseek-harness`）已经内置了一条完整的、fail-closed 的**审批缝隙（approval seam）**：工具派发前会走 `tools/pre-execute` 瀑布，任何一个拦截器返回 `{ kind: 'ask' }` 就会**在工具执行前原地阻塞**，经 `ctx.approval.request()` 询问一个**注册式回答器瀑布**，拿到 `allowed-once` 才放行、否则转成一条 `isError` 的工具结果回到模型 —— **模型拿到的是「被拒」而不是崩溃**，回合继续、可重试、全链路落审计。

我们要做的只有三件事：**① 在正确的接缝上产生 `ask`（策略引擎）；② 把 ask 送到人面前（收件箱 + 对话页）；③ 让人批的结果沿原路返回，让模型自然续跑。**

而「模型执行到第 3 个工具需要审核并停止 → 审核通过后如何继续」这个问题的答案，**vendor 的架构已经天然解决了**：**审核不打断回合、不杀 agent、不重开流**。工具调用本身在 `pre-execute` 阶段就 `await` 住了，整个 agent 循环挂在这一步的 Promise 上（0 CPU、不流式、不产生新事件帧）。人在收件箱点「通过」，回答器 settle，Promise resolve，工具照常执行，模型继续第 4 个工具。**「停止」只是「挂起」，不是「终止」。**

---

## 一、vendor（deepseek-harness）的审批机制（源码级）

### 1.1 在链路里的位置：工具执行**之前**的一道闸

```
模型产出 tool/call
  → dsh-tools 派发
  → ctx.waterfall('tools/pre-execute', exec)      ← 瀑布，多个拦截器按序
        ├─ 返回 {kind:'allow'}  → 直接跑
        ├─ 返回 {kind:'deny'}   → 合成 isError 结果，不跑（原因给模型）
        ├─ 返回 {kind:'cancel'} → 合成「已中断」结果
        └─ 返回 {kind:'ask'}    → ★ 走审批缝隙（本文主题）
  → serviceAsk(exec, ask)                         ← 只在 ask 分支进入
      → ctx.approval.request({ agent, toolName, callId, reason, signal })
          → ApprovalService：先查会话策略
              ├─ policy='never' → 直接 'rejected'（不打扰任何人）
              └─ policy='ask'   → 派发 `approval/request` 瀑布（agent scope）
                    → 回答器们：返回 outcome 或 next() 让位
                    → 无回答器/回答器抛错 → 'unavailable'（fail-closed）
          → 返回 outcome ∈ { allowed-once | rejected | cancelled | unavailable }
      → outcome 一对一映射：
          allowed-once → { kind:'allow' }        放行，工具照常执行
          rejected     → { kind:'deny' }         模型看到「用户拒绝了」
          cancelled    → { kind:'deny' } + 标记  模型看到「审批被取消」
          unavailable  → { kind:'deny' }         模型看到「没有审批通道」
  → 工具执行 / 或合成 denied 结果
  → 结果进上下文，模型继续下一步
```

源码位置：`packages/core/tools/src/index.ts`

- `prepareExecution()` L1503–1538：`tools/pre-execute` 瀑布 → `serviceAsk()` → 决策落地。
- `serviceAsk()` L1727–1768：`ctx.get('approval')` **机会式取用**（没装 ApprovalService 就降级为 deny），outcome 逐一映射。
- `PreToolDecision` 类型 L607–611：`allow | deny | cancel | ask`。注释明写 *"`ask` runs only after an approval service returns `allowed-once` and otherwise denies"*。

### 1.2 关键设计（决定我们怎么用）

| 设计点 | vendor 的做法 | 对我们的意义 |
|---|---|---|
| **阻塞位置** | 在 `pre-execute`（**工具执行前**），不在模型生成后 | 未审核的数据**一个字节都不进上下文**（正好满足 `plugin.zh.md` §1.8 的硬约束） |
| **挂起语义** | 工具调用 `await` 在 Promise 上，**回合不结束** | 「停止」= 挂起，不是终止；无需重开会话、无需重放 |
| **审批 `ask` 的位置** | **只有工具调用层**（`pre-execute`） | ★ 这是**最大的结构性限制**，见 §1.5 |
| **安全性** | 缺回答器/抛错/返回非词表值 → 一律 `unavailable` → deny | fail-closed 是默认，不是可选项 |
| **一次性** | `allowed-once` 是唯一授权值；**没有**「一直允许」 | 持久授权必须我们自己在策略层实现（见 §3.5） |
| **策略两档** | 会话级 `ask` / `never`（`approval/policy` 事件，可回放） | `never` 给无人值守/CI；交互场景用 `ask` |
| **审计** | 自动落 `approval/asked` + `approval/decided` 两条**仅日志**事件（不进模型上下文），要求在一个 turn 内成对 | 合规留痕**白送**；不要自己再写一套 |
| **请求载荷** | `ApprovalRequest` = `agent / toolName / callId? / reason? / displayReason? / signal?` —— **刻意不带工具参数** | 参数通过 `callId` 挂到已流式输出的工具卡片上，不渲染第二份会漂移的副本 |
| **路由** | `approval/request` 是 **agent-scoped 瀑布**；回答器只答它 own 的 agent | 多会话并发时天然隔离，不会答错人 |
| **回答器顺序** | 瀑布：返回即占用、`next()` 让位；**兄弟顺序不是优先级机制** | 需要「先问本地收件箱，再问 IM，再问 OA」时，用 `next()` 串联，别指望注册顺序 |
| **`sourced` 通知** | `setPolicy()` 会往模型投一条 `user-approval` 来源的消息 | 策略变更对模型可见，避免模型蒙在鼓里 |

### 1.3 现成的两个回答器（可直接抄的参考实现）

#### (a) Web 浏览器回答器 —— `packages/client/ui-approval`

这是 vendor 官方 UI 的回答器，**它的 UI 形态值得我们对齐**：

- **不是模态弹窗，也不是独立浮条**，而是**接管输入框（composer takeover）**：一轮里出现待审批时，输入框位置变成审批卡片（`ApprovalPanel.tsx`）。
- 卡片内容：`StateDot(warning)` + 「等待中」/ **原因（`reason` 或本地化 `displayReason`）** / **可选的相关工具详情**（通过 slot `conversation.approval.detail` 用 `callId` 渲染）/ 两个按钮【拒绝】【允许一次】。
- 键位：`Enter` = 允许、`Esc` = 拒绝；并在 mounted 期间**占用这两个键**防误触（IME/输入控件除外）。
- **可委托**：还有别的回答器（如 IM）时，UI 答不上来可以 `delegate()` → 回落给下一个回答器。**这是多通道审批的核心**。
- **一次性严格**：`explanation`（`answerable` 锁）—— 一个 pending 只能被答一次；被撤销/替换的请求不能再接受回答；一个失败的答案不能解锁它的替代者。

#### (b) ACP 机器回答器 —— `packages/acp/acp` L155–178

给无人/程序化客户端用的：把审批转成 ACP 的 `session/request_permission`，给 `allow-once` / `reject-once` 两个选项，**绝不从客户端未知响应推断持久授权**。它是「机器审批」的样板。

> **同一个瀑布上可以挂多种回答器**：浏览器挂人的回答器、ACP 挂机器的回答器、未来 IM/OA 各挂各的 —— vendor 的 `approval/request` 就是为此设计的注册式插槽。

### 1.4 ⭐ 我们已经接上了这条缝（现状盘点）

**这不是从零开始 —— DSH 进程里已经有一个能工作的 answerer。**

| 层 | 文件 | 现状 |
|---|---|---|
| 产生 `ask` | `dasep-plugins/asset-authorization/dasep-skill-guard/src/sections/guards.ts` | ✅ 读 `config/permission-matrix.json` → `tools/pre-execute` 返回 `allow / deny / ask`；ask 前登记 `registerPolicyAsk(callId, sessionId, grantKey)` |
| 进程内 store | `dasep-common/src/types/approval-store.ts` | ✅ pending 表 + settle 回调 + 120s 超时（超时=rejected，fail-closed）+ 回合级授权记忆（`noteTurn` / `hasTurnGrant`） |
| 回答器（answerer） | `dasep-desktop/host/dasep-approval.ts` | ✅ 订阅 `approval/request` 瀑布（`prepend`），`takePolicyAsk(callId)` 分辨「策略询问（turn）」vs「沙箱提权（once）」，调 `askForApproval` 挂 pending |
| RPC 通道 | `host/dasep-tools.ts` + `src/services/client.ts` | ✅ `dasep/approval/pending` / `dasep/approval/respond` |
| 对话页 UI | `src/components/chat/PermissionAskBar.tsx` | ✅ 输入框**上方**兜底弹条（轮询 800ms），按 scope 渲染「本回合允许 / 仅本次允许 / 禁止操作」+ 说明行 |
| 工具卡片内嵌 | `src/components/chat/turn/ToolCard.tsx` L263–278 + `src/store/approvalPendings.ts` | ✅ 同工具名匹配到 pending 时，卡片内渲染「允许 / 拒绝」（P1-C 已落地） |
| 审核中心插件 | `dasep-plugins/execution-collaboration/dasep-approval/` | ⬜ **占位**：只有 `cordis.yml`（配置项齐全）+ `ws-inbound.ts`（云端下行消息 → UI 上抛，业务处理待填充） |
| 审核中心页面 | `src/components/ApprovalCenter.tsx` | ⬜ **纯本地演示**（`data/home.ts` 的假数据 + `useState`），无后端 |
| 业务策略引擎（四层规则） | — | ⬜ **完全未做** |

**结论：管道通了，业务侧是空的。** 今天能跑的只有**系统权限**（skill-guard 的矩阵闸门）。本文要设计的是把 `plugin.zh.md` §1.8 的**业务审核策略**接到**同一条已经通了的管道**上。

### 1.5 四个必须知道的结构性限制（否则方案会跑偏）

**限制 A：`ask` 只能发生在「工具调用」这一刻。**

vendor 的审批缝只有 `tools/pre-execute` 一个入口。所以：

- ✅ 「调用订单系统导出 API 需要审核」—— 天然支持（它是个工具调用）。
- ❌ 「模型回复里出现了未经审核的客户名单」—— **没有 hook**。vendor 没有「模型输出审校」这个接缝。
- ❌ 「模型生成了需要审核的回复」—— 同上。

**模型的回复不是工具调用，`pre-execute` 拦不到它。** 想审「模型的回复内容」，有三条可行路线（详见 §3.4）：

1. **把「返回数据给模型」也做成工具调用**（连接器的查询/导出本来就是工具）→ 用 `pre-execute` 拦，这是**主推路线**；
2. `tools/post-execute` 瀑布（有 `block` 决策）→ 可以**事后拦工具结果**（在结果进上下文前把它变成 `isError`）—— 这是「结果侧审核」的现成接缝（见 §3.4）。⚠️ **但它不能人批**（`PostToolDecision` 无 `ask`，见 §3.4.1）；
3. `dasep-guardrail` 的合规词表 + 双向脱敏（`plugin.zh.md` §2.6 第 18 项）→ 审**模型输出文本**，但它属于护栏层、不是审批层；真要「人批模型回复」需要新增一个**回合末审核点**（本方案给出设计，但标注为**扩展项**）。

> ⚠️ **特别注意**：vendor 的 `tools/pre-execute` 里 `PreToolDecision` 的注释明写 *"Input rewriting is excluded because arguments are already logged and presented"* —— **审批不能改写工具参数**。想做「redact 脱敏」得在**工具结果侧**（`post-execute` 或工具自身）做，不能在 pre-execute 改参数。

**限制 B：授权是「一次性」的。**

`allowed-once` 是唯一授权值。这意味着**「以后这类操作都别再问我」必须由我们自己实现**。

- 我们**已经**实现了「回合级」记忆（`approval-store.ts` 的 `turns` 表 + `hasTurnGrant`）—— 授权一次，**本回合内同格**不再问。
- **跨回合 / 永久授权**没做（`permission-model.zh.md` §0 的 **P4** 标为「⬜ 未做」，且注明「目录类不可实现」）。业务审核的「总是允许该连接器的导出」显然是产品要的，**必须在策略层落一条持久规则**，而不是指望 approval 通道。设计见 §3.5。

**限制 C：审批只能在「已开启的回合」内发起 —— 这决定了长时审批必须换形态。** ★

`ctx.approval.request()` 有硬校验：**会话必须处于回合内**（`hasOpenTurn`），空闲时直接 `throw`。源码见 §5.1。

设计理由是「**审计对必须被回合包住**」：`approval/asked` + `approval/decided` 必须成对且落在回合的 commit/replay 边界内，裸露在回合之间的事件在崩溃恢复时会被当成「crash-tail garbage」丢弃。

**推论（重要）**：**「挂起回合」只适合秒级~分钟级的人在场审批。** 原文档早期设想的「4 小时超时 / 转交 / 加签 / 离机审批」**不可能靠挂起回合实现**（回合要开 4 小时、期间会话无法复用、DSH 一重启就成孤儿）。
⇒ **必须走双轨**：轨 1（回合内同步审批）+ 轨 2（回合外「单据 + 重放」）。详见 §3.10。

**限制 D：子 agent 的审批被钉死为 `never`（vendor 明确决策）。**

被委派的子 agent **不参与审批** —— 它的任何 `ask` 都在咨询应答者**之前**确定性解析为 `rejected`（原因：subagent 会话不进侧栏、没有任何产品界面能展示，Issue #1723）。源码/决策见 §5.4。

⇒ 「子智能体调业务工具需审核」**vendor 层面不支持**，必须改为「**父级闸门**」（在 spawn 调用的那次工具上审核）或「子 agent 单据化」。**不要**指望 ask 冒泡到父会话 UI。

### 1.6 ⭐ 「业务审核」到底审什么：四类审核对象（含**提示词 / 技能 / 连接器**）

> ⚠️ **本节是为了彻底划清边界。** 「业务审核」**不是**「本地文件读写 / 执行命令的授权」—— 后者是**系统权限**（三档档位 + 沙箱围栏，归 `permission-model.zh.md`）。本节的审核对象全部是**有业务语义**的东西。

| # | 审核对象 | 具体是什么 | 例 | 落在哪个接缝 |
|---|---|---|---|---|
| **O1** | **动作 / 数据类** | 业务系统的一次操作或数据流出 | 「订单系统导出当天订单」「查询全部客户联系方式」「给客户发短信」 | `tools/pre-execute` → `{kind:'ask'}`（**主战场**，§3.1 A 层） |
| **O2** | **资产类** ★新增 | **提示词包 / 技能 / 连接器（模板与实例）/ Agent 角色包** 的**启用与使用** | 「启用这个第三方技能」「这个连接器实例可以让销售用」「这个提示词包可被注入」 | **两段式**：安装/启用门（`dasep-asset-market` + `dasep-rbac`）+ 使用时的 `pre-execute` 闸门（§1.6.2） |
| **O3** | **输出类** | 模型**对外产出**的文本 | 「自动回复客户的话术」「对外公告文案」 | ⚠️ vendor **无现成接缝**（限制 A）；靠 `dasep-guardrail` 词表，或新建回合末审核点（**C 层，标二期**，§3.4） |
| **O4** | **配置类** | 审核/授权/策略**本身的变更** | 「把『导出订单需审核』改成『免审』」「给某员工批量授权」 | 走 `dasep-audit` + `dasep/remote/command` 二次确认；**高敏变更需管理员会签**（§3.14(b) 的覆盖规则 / §3.14(c) 的审核人解析） |

#### 1.6.1 为什么资产类（O2）**必须**纳入本方案

用户原话覆盖了这点：*「还包括商户/级别 提示词、技能、连接器」*。而现有 `plugin.zh.md` 已经为此铺好了地：

- **资产（Asset）**的定义就是「可被授权的**能力单元**：Skill / 提示词包 / 连接器 / Agent 角色包 / 知识库 / 模型密钥组」（`plugin.zh.md` §0）。
- `dasep-rbac` 的**唯一职责**是「这个主体能不能用这个资产」，`filterVisible()` **在注入 Agent 上下文之前**裁剪 —— 「**无授权用户连提示词都看不到**」（`plugin.zh.md` §8）。
- `dasep-asset-market` 负责「声明权限校验、免责声明透传」「**用户可以随便安装内核支持的 Skill，但必须管理员授权才能使用**」（`plugin.zh.md` §11 / §820 行）。

**⇒ 关键区分：「安装 ≠ 可用 ≠ 每次可用」，三态各有其门。**

```
① 安装（Install）      ── 谁都能装（内核支持的），装前做「声明权限 vs 实际行为」一致性校验
                          ↓ 门 A：dasep-asset-market（声明权限校验 + 租户开关）
② 授权（Grant）        ── 管理员把「这个资产」授权给 租户/部门/用户/角色
                          ↓ 门 B：dasep-rbac（can() / filterVisible()）—— 授权 ≠ 审核
③ 每次使用（Use）      ── 该资产**每次被实际调用**时，是否还要人批
                          ↓ 门 C：dasep-approval（本方案！）—— 这才是「业务审核」
```

> **⚠️ 三态不可混（沿用 `plugin.zh.md` L-7「授权 ≠ 审核」）**：
> 「有授权」只代表**能用**；「需审核」代表**每次用都要人点头**。一个已授权的连接器，仍然可以在每次「导出当天订单」时要求人批。
> **本文（业务审核）只管门 C**；门 A/B 归 `asset-authorization` / `rbac` / `asset-market`。**不要**把「能不能用」（rbac）和「这次要不要批」（approval）写进同一张表。

#### 1.6.2 资产类审核（O2）**如何**落到同一条管道

有**两种**粒度，都要，但形态不同：

| 粒度 | 场景 | 实现 | 归谁 |
|---|---|---|---|
| **资产级「生效前」审核** | 装/启用/放开一个技能或提示词包 | 走**管理面审批流**（不是对话页）：`dasep-rbac` 的 `grant()` 前置一个「需管理员确认」状态；高敏资产**默认 deny**，需显式授权 | `asset-authorization`（**不是**本方案的对话内审批） |
| **资产级「每次用」审核** | 「这个连接器**每次导出**都要批」 | ✅ **就是 O1** —— 资产（连接器）被调用时**本来就是一个工具调用**，天然进 `pre-execute`，用 L1（连接器实例级）规则即可 | **本方案**（§3.2 L1/L2） |

**推论**：**资产类审核不需要新接缝**。它的「每次用」形态**自动**落到 O1 的同一条管道上；它的「生效前」形态是管理面的授权动作（`rbac`），只需在策略里体现为「**L1/L2 规则按资产维度配置**」。

**唯一需要新增的是「资产维度的策略键」**：现有四层键是 `connectorId` / `+action` / `+params` / 风险默认。要支持「**某技能/提示词包被调用时需审核**」，把 L1 的键从「连接器实例」**泛化**为「**任意 `AssetRef`**」（技能 id / 提示词包 id / 角色包 id / 连接器实例 id）：

```yaml
approvalPolicy:
  rules:
    # 既有：连接器动作级
    - match: { asset: { kind: connector, id: 'order-system' }, action: 'order.export' }
      action: approve
    # ★ 新增：技能 / 提示词包 / 角色包 也走同一套四层规则
    - match: { asset: { kind: skill, id: 'third-party-crm-sync' } }
      action: approve
      reason: '第三方技能会写入 CRM，需主管确认'
    - match: { asset: { kind: prompt-pack, id: 'contract-review-v3' }, risk: high }
      action: approve
```

> 这样「提示词 / 技能 / 连接器」**共用**同一张策略表、同一条审批管道、同一个收件箱 —— 符合 §3.0 的「单一裁决点」原则。

#### 1.6.3 与「商户 / 级别」的关系（一句话预告）

上面所有规则都要能**按租户/商户、按级别**配 —— 详见 **§3.14**（`租户 → 部门 → 用户` 多级策略与审核人解析）。**商户维度是 O1–O4 全部对象的作用域**，不是并列的第五类。

> **⭐ O1–O4 的字段级契约已落地到文档**：`unified-permission-rbac.zh.md` **§6.5.1 `ApprovalSubject`**
> 给四类对象定了统一的 `kind`（`operation` / `skill` / `connector` / `prompt-pack` / `agent-reply` / `policy-change`），
> **§6.5.2 `ApprovalTask`** 给审核单定了跨天所需的字段（`idempotencyKey` / 绝对 `expiresAt` / `consumedAt` / `tenantId`）。
> ⚠️ 关键结论：**`kind` 只是语义归类，不是四个接缝** —— 三类被审对象（工具 / 技能 / 连接器动作）**物理上都落在同一个 `tools/pre-execute`**。

---

## 二、业界主流 harness 客户端怎么做（横向对比）

| 客户端 | 闸门位置 | 交互形态 | 授权粒度 | 无人值守 | 对我们的启发 |
|---|---|---|---|---|---|
| **Claude Code** | `PreToolUse` hook（**在权限规则之前**跑）+ 规则引擎 + `canUseTool` 回调 | 终端内联提示（allow once / allow always / deny） | 会话 / 项目 / 全局分层 allow 规则（`Bash(npm test *)` 这种**限定式**规则） | `permissionMode: dontAsk` / `bypassPermissions` | ★ **deny > ask > allow 的优先级链**；hook 可 `deny` 或 `ask`（**与我们 `pre-execute` 瀑布同构**）；**限定式规则**（工具+参数模式）正是我们要的参数级审核 |
| **OpenAI Codex CLI** | `sandbox mode × approval policy` **双轴** | 终端提示；**批准后重试到沙箱外**执行 | `approval_policy ∈ never / on-request / on-failure`（旧 `untrusted` 已退役） | `never` + `read-only` = CI 模式 | ★ **双轴正交**（能做什么 × 何时要问）—— 我们的「系统权限 × 业务审核」正是这个形状；**on-failure**（失败后才问）值得抄给「区外写」 |
| **Cline** | 每个文件写 / 终端命令**逐步**审批 | 「逐条批准」UI；显式批准每一处 diff / 每条命令 | 每步批准 + 「自动批准」开关 | YOLO 模式（全自动） | ★ **逐条批准 + 审批前后 diff 展示**；审批界面就是它的核心卖点（"governance posture"） |
| **Cursor** | 编辑自动应用（配置文件除外），**终端命令默认要批** | 事后 diff 审查 + 终端提示 | 按作用域 allow 规则 | 默认较自动 | 「**批准前 vs 回滚后**」的差别 —— 审批应当在**副作用之前**（我们是，vendor 也是） |
| **OpenCode** | 多数权限默认 `allow`（含 bash） | 默认不问 | 规则 | 默认放开 | 反面教材：**默认放开**的代价是审计不可控 |
| **Devin / Windsurf** | 只读动作自动批，**shell / 文件写每次都问** | 提示 | 作用域 allow | — | 「**只读自动、写入必问**」的默认档值得参考 |
| **Zed** | `tool_permissions.default = "confirm"` | 提示 + `always_allow` 覆盖 | 按工具 | — | 默认 `confirm` 是安全基线 |
| **OpenHands** | 每个动作都问 | 提示 | — | `--always-approve` | CLI 默认「永远问」，headless 才放开 |

**横向结论（三条）**：

1. **业界共识：闸门在副作用之前，且默认 fail-closed。** 我们（vendor）的做法完全对齐，甚至更严（缺回答器就 deny，不是放行）。
2. **交互形态分两类**：(a) **终端/编辑器的内联提示**（Claude Code、Cline、Zed）—— 强上下文、就在工具行旁边；(b) **独立收件箱**（企业级 HITL、OA 审批）。**我们需要两者都有**：对话页内联管「当场快速批」，收件箱管「离开会话后仍可批 + 批量 + 转交」。
3. **审批的粒度必须能细到参数**（Claude Code 的 `Bash(npm test *)`、Codex 的 workspace 边界）。`plugin.zh.md` §1.8 的 **L3 参数模式级**（`rows >= 1000`）正是这个需求 —— 而且 vendor 的 `ask.reason` / `displayReason` 能把它讲清楚。

---

## 三、DASEP 方案设计

### 3.0 总架构（一张图）

```mermaid
flowchart TB
    subgraph DSH["DSH 进程（agent 循环同进程）"]
        Call["模型产出 tool/call"] --> Pre{"tools/pre-execute 瀑布"}
        Pre -->|"allow"| Run["工具执行"]
        Pre -->|"deny"| Deny["合成 isError 结果"]
        Pre -->|"ask"| SA["serviceAsk → ctx.approval.request"]
        SA --> AS["ApprovalService<br/>策略: ask / never"]
        AS --> WF["approval/request 瀑布<br/>(agent scoped)"]
        WF --> AN["dasep-approval answerer<br/>host/dasep-approval.ts"]
    end

    subgraph STORE["进程内共享 store（同进程单例）"]
        ASK["approval-store<br/>pending 表 + 回合授权"]
        POL["**新** approval-policy-store<br/>业务审核策略 + 单据表"]
    end

    subgraph PERSIST["★ 持久化（跨重启 —— §3.13 硬需求）"]
        DB["**新** 单据表<br/>本地 sqlite（权威）<br/>+ 管控面镜像（SaaS）"]
        RECON["**新** 启动对账作业<br/>孤儿 asked 对账 + 非终态单据扫描<br/>绝对 expiresAt 读时惰性过期"]
    end

    AN --> ASK
    GP["**新** dasep-business-gate<br/>四层策略引擎 → ask/deny/allow<br/>作用域: 租户/部门/用户(§3.14)"] -.->|"登记 callId→单据"| POL
    GP -.-> Pre
    POL <-->|"写读单据"| DB
    DB --> RECON

    ASK --> RPC["dasep/approval/pending · respond<br/>(host/dasep-tools.ts)"]
    RPC --> UI1["对话页：输入框上方授权条<br/>PermissionAskBar"]
    RPC --> UI2["对话页：工具卡片内嵌审批<br/>ToolCard + useApprovalPendings"]
    RPC --> UI3["**新** 审核收件箱页<br/>ApprovalInbox（列表/详情/批量/转交）<br/>B5a 轨1视图 / B5b 轨2单据"]
    POL --> RPC

    UI1 --> RPC2["respond → settle"]
    UI2 --> RPC2
    UI3 --> RPC2
    RPC2 --> AN2["answerer 返回 outcome"]
    AN2 --> WF2["瀑布 settle"] --> SA2["allowed-once → 放行<br/>否则 → deny 结果"]
    SA2 --> Run
    SA2 --> Deny

    AN -.->|"audit 自动落"| AUD["approval/asked + approval/decided<br/>（仅日志，不进上下文）"]

    RECON -.->|"★ 轨 2 续跑：<br/>按 sessionId 注入消息<br/>（不自动重放）"| Call
```

**核心原则（沿用 `permission-model.zh.md` §7.2 铁律）**：**N 个决策源 → meet（最严者胜）→ 1 个决策 → 至多 1 次审批**。业务审核（`dasep-approval`）与系统权限（`skill-guard`）、沙箱提权（vendor `approveEscalation`）**共用同一条 approval 通道、同一个 answerer、同一套 UI** —— 绝不新开第二套审批。

> ★ **两条贯穿全篇的硬约束**（2026-10-14 用户明确追加）：
> 1. **持久化**：审批会跨天 / 关机 / 重启 ⇒ 单据必须落盘（`PERSIST` 子图，§3.13）。
> 2. **作用域**：所有策略都要能按 **租户（商户）/ 部门 / 用户** 分级（`GP` 的作用域输入，§3.14）。

### 3.1 三层职责划分（谁在哪一层产生 `ask`）

| 层 | 位置 | 产生什么 | 典型场景 |
|---|---|---|---|
| **A · 工具调用层** | `tools/pre-execute` 瀑布 | `{kind:'ask'}` | 连接器动作需审核（`order.export`）、内部工具 / 云端 RCP 工具需审核、参数越阈值（`rows>=1000`）、风险默认（POST/PUT/DELETE） |
| **B · 工具结果层** | `tools/post-execute` 瀑布 | `{kind:'block'}`（把结果变成 `isError` 更正反馈） | 工具**已经跑完**但结果命中敏感字段 / 合规词表 / 数据量超限 → **在结果进上下文之前拦掉**，让模型拿到「被拦」而不是数据 |
| **C · 回合输出层**（扩展项） | 新增回合末审核点（**vendor 无此接缝**，需自建） | 挂起回合 tail + 审核模型回复文本 | 「模型回复本身需要业务审核」（如自动回复客户、对外文案） |

> **B 层是「结果侧审核」的现成接缝，很多人会漏掉它。** 对于「查询类连接器」——调用本身无害，但**返回的数据**敏感 —— `post-execute` 的 `block` 比 `pre-execute` 的 `ask` 更贴切：可以让查询先跑（拿到真实数据做脱敏/抽样），再决定放不放行。`permission-model.zh.md` 的 `redact` 动作**应该在这里落地**。

### 3.2 策略引擎：`plugin.zh.md` §1.8 的四层规则 × 五动作

**四层匹配（自上而下短路，命中即停）**

| 层 | 键 | 例子 |
|---|---|---|
| L1 连接器实例级 | `connectorId` | 「订单系统」整体需审核 |
| L2 动作级 | `connectorId` + `action` | `order.export` 需审核；`order.detail` 免审 |
| L3 参数模式级 | action + 参数正则 / 阈值 | `rows >= 1000` 需审核 |
| L4 风险默认 | HTTP method / 数据量 / 敏感字段 | 所有 `POST/PUT/DELETE`、所有导出、命中 `idCard/phone/bankAccount` |

**五动作 → 落到哪个接缝**

| 动作 | 语义 | 落到哪 | 实现要点 |
|---|---|---|---|
| `pass` | 直接放行 | pre-execute 返回 `allow` | — |
| `approve` | **进审核队列，通过后才返回数据** | pre-execute 返回 `{kind:'ask'}` | 参数已就绪 → 生成**审核单**（业务类型/单据/金额/风险/差异） |
| `redact` | 脱敏后放行 | **post-execute `block` + 替换** 或工具内做 | ⚠️ **不能**在 pre-execute 改参数（vendor 明禁） |
| `limit` | 限量放行（如最多 100 行），超出转审批 | 工具参数改写**不可行** → 改为**工具内实现**或 post-execute 裁剪 | 同上 |
| `block` | 直接拒绝 + 审计 | pre-execute 返回 `{kind:'deny', reason}` | 原因进模型上下文，让它知道为什么 |

**配置真源**：`plugin.zh.md` §1.8 定的是**云端管控面 #10 元数据域**（A 类，禁止落本地文件）；本地模式存本机。建议新增 `config/` 下的本地策略文件仅用于**本地模式 / 开发**，与 `permission-matrix.json`（系统权限 B 类）**分文件**——两者权威源与生命周期完全不同（`permission-model.zh.md` §7.6 第 5 条的结论）。

**合流点（关键）**：策略引擎的产出**必须**与系统权限合并后再决定是否 `ask`：

```
系统权限矩阵(pre-execute) ─┐
业务审核策略(新) ──────────┼→ meet（hide > deny > ask > allow，最严者胜）→ 单决策
沙箱提权(vendor 自带) ─────┘
```

- 多个源都要 `ask` → **去重成一条**（理由合并），**只弹一次**（这是 `permission-model.zh.md` §7.2 规则 3 的不变量）。
- 任一源 `deny` → 立即否决，不许另一个源 `allow` 翻案（单调）。
- 决策带 `source` + `revision` 落 `dasep-audit`。

### 3.3 ⭐ 审核单模型（业务审核 vs 系统授权弹条的区别）

现有的 `ApprovalAskView`（`approval-store.ts`）只有 `id / sessionId / toolName / reason / displayReason / askedAt / scope / grantKey` —— 这够**系统权限**用（「允许本回合写文件吗」是个二元问题），但**不够业务审核**。

业务审核要展示「**批什么**」：`plugin.zh.md` §2.6 第 22 项明确要求「**审核单标准化：业务类型、单据、金额、风险级别、附件、变更前后差异**」。建议**扩展**（而不是重造）为：

```ts
/** 业务审核单（在 ApprovalAskView 基础上扩展；系统权限场景字段留空即可复用）。 */
interface BusinessApprovalTask extends ApprovalAskView {
  /** 单据类别：connector.export / rpc.call / agent.reply / tool.invoke */
  taskKind: string
  /** 关联工具调用（P1-C 挂卡片的关键 —— vendor 已有 callId，我们尚未透传，见 §3.6）。 */
  callId?: string
  /** 业务类型 / 单据号（连接器给出：order / customer / …）。 */
  business?: { type: string; id?: string; title?: string }
  /** 金额（有则展示，风控关注点）。 */
  amount?: { value: number; currency: string }
  /** 风险级别（策略引擎判定，决定卡片配色与默认动作）。 */
  risk: 'low' | 'medium' | 'high'
  /** 命中的策略规则（审计 + 「为什么问我」）。 */
  matchedRule?: { layer: 'L1' | 'L2' | 'L3' | 'L4'; ruleId: string; reason: string }
  /** 参数摘要（给人看的「要做什么」，不是完整参数副本）。 */
  argsSummary?: string
  /** 变更前后差异（写类操作 / 数据导出范围）。 */
  diff?: { before: string; after: string }
  /** 附件（大结果预览、导出样例前 N 行）。 */
  preview?: { label: string; content: string; truncated: boolean }
  /** 审核人要求（从策略取：角色 / 人 / 超时 / 升级）。 */
  approval?: { approvers: string[]; timeoutMs: number; onTimeout: 'reject'; escalateTo?: string }
  /** 状态机。 */
  status: 'pending' | 'approved' | 'rejected' | 'transferred' | 'expired'
}
```

**为什么复用 `ApprovalAskView` 而不是另起一套**：UI（授权条 / ToolCard / 收件箱）只需读一个类型；系统权限的 ask 与业务审核的 ask 走**同一条 pending 表、同一个 respond RPC**。多出来的字段在系统权限场景下为空，UI 降级渲染即可。

> ⚠️ **敏感数据边界**：审核单里放的是**摘要与预览**，不是原始数据。`plugin.zh.md` §2.6 第 22 项明写「**不存被审核数据原文**」、「原始返回报文明文不落盘（L-5）」。预览只给前 N 行 + `truncated` 标记；详情要拿原始数据，走**带权限校验的二次请求**。

### 3.4 「模型回复涉及业务审核」怎么办（限制 A 的解法）

| 想要的语义 | 推荐接缝 | 说明 |
|---|---|---|
| 调用业务工具前审核 | `pre-execute` → `ask` | 主路线，已通 |
| **工具返回的数据**要审核后才能进模型 | `post-execute` → `block` | ★ **现成接缝**（但只能**自动**）：工具已跑完，按规则把结果变 `isError` + 反馈，数据不进上下文。适合「查询类连接器返回敏感数据」 |
| 工具返回数据要**脱敏**后进模型 | `post-execute` → `accept` + 替换 `content` | `accept` 支持替换 `content`；`redact` 动作落这里 |
| **工具返回的数据要「人批」后**才进模型 | ⚠️ **做不到** → 只能在 `pre-execute` **跑之前**先 `ask` | 见 §3.4.1：`post-execute` **没有 `ask`** |
| **模型对用户的最终回复**要审核 | ⚠️ **无现成接缝** → 需自建「回合末审核点」 | vendor 没有「模型输出审校」hook。可行做法：**让这条回复也经过一个工具**（如 `submit_reply(text)`），或用 `agent/pre-step` / 回合 tail 拦截。**建议作为二期扩展，不要塞进一期** |
| 模型回复命中合规词表 | `dasep-guardrail`（护栏层，非审批层） | 词表 + 双向脱敏；无需人批的自动处理走这里 |

**建议的一期边界**：**A 层（pre-execute `ask`）+ B 层（post-execute `block`/redact）**。C 层（回合末审核模型回复）标记为二期，因为它需要 vendor 提供新接缝或我们自建——**不要在一期假装能做**。

#### 3.4.1 ⚠️ `post-execute` **不能**做人批（措辞修正）

`packages/core/tools/src/index.ts` L613–619，`PostToolDecision` 的**完整定义**：

```ts
export type PostToolDecision =
  | { kind: 'accept'; content?: ContentBlock[]; value?: never; additionalContexts?: UserMessage[] }
  | { kind: 'accept'; value: JsonValue; content?: never; additionalContexts?: UserMessage[] }
  | { kind: 'block'; feedback: ContentBlock[]; additionalContexts?: UserMessage[] }
```

**没有 `ask`** —— 与 `pre-execute` 的 `PreToolDecision`（含 `ask`）形成鲜明对比。`post-execute` 只能**按规则自动**处理，**没有「停下来问人」的能力**。因此上表第 2 行必须理解为：**「自动审核」**（按合规规则自动 block/脱敏），**不是**「弹给人批」。

| 想要的语义 | 能不能做 | 结论 |
|---|---|---|
| 工具结果**按规则**拦掉/脱敏 | ✅ `post-execute` | 这是它的正确用法 |
| 工具结果**要人批**后才进模型 | ❌ 无通道 | **只能在 `pre-execute` 先 `ask`**（在工具跑之前问），或让**工具内部自己**发起审批（走轨 1 / 轨 2） |

> **一句话**：**`pre-execute` = 唯一的人批接缝；`post-execute` = 自动后处理（脱敏 / 裁剪 / 阻断）。**

### 3.5 授权粒度与「不再问」（限制 B 的解法）

vendor 只给 `allowed-once`。四档授权**必须我们在策略层实现**：

| 档 | 语义 | 实现 | 现状 |
|---|---|---|---|
| **仅本次** | 只批这一次调用 | `respond(allow)` → `allowed-once`，不记任何东西 | ✅ 已有（`scope='once'`） |
| **本回合内同类** | 本回合同格不再问 | `approval-store` 的 `turns` 表 + `hasTurnGrant`；`agent/pre-step` 换回合清空 | ✅ 已有（`scope='turn'`） |
| **本会话内同类** | 本会话不再问 | 按 `(sessionId, grantKey)` 记一个集合，会话结束失效 | ⬜ 需新增（`approval-store` 扩展） |
| **总是允许**（持久） | 跨会话永久生效 | **落策略层的一条规则**（不是 approval 通道！）：写到业务审核策略的「我的例外」段，带 `expiresAt`；策略引擎下次匹配时直接 `pass` | ⬜ 需新增 |

**关键设计**：前三档是**运行态记忆**（内存，会话粒度），第四档是**策略**（持久，可撤销可审计）。**两者不要混在一个 store 里** —— 第四档必须能在「设置 → 审核策略」里被用户看见、撤销，并且落 `dasep-audit`。

⚠️ **`permission-model.zh.md` §0 的 P4 注明「目录类不可实现」**：因为系统权限的档位是**目录/路径**，无法枚举「所有当前目录 + 未来新增的目录」。但**业务审核的 grantKey 是`连接器实例 + 动作`（可枚举、有界）**，所以**业务审核的「总是允许」是可实现的** —— 这是两者的重要区别，别被 P4 的结论误伤。

### 3.6 `callId` 透传（P1-C 的前置依赖）

`model-output-presentation-gap.zh.md` 的 **P1-C**（审批挂到工具卡片）**已经有 UI 代码**（`ToolCard.tsx` L263–278），但注释里写明：

> 「与 DSH 的 `ApprovalRequest.callId` 不同，我们的 `ApprovalAskView` **没有 `callId`**（后端透传暂未落地，见 P1-C），前端按 `toolName` **近似匹配**最近的同工具 running 卡片」

**这是个真问题**：同回合连续调同一个工具（比如连续 3 次 `order.export`）时，「按工具名匹配」会把审批挂到**错误的卡片**上。

**修法（很小）**：vendor 的 `ApprovalRequest` **本来就带 `callId`**（`tools/src/index.ts` L1747 明确传 `callId: exec.callId`）。只需在 `host/dasep-approval.ts` 收到请求时把 `req.callId` 一起 `askForApproval({...})` 存进 `ApprovalAskView`，前端改为**按 `callId` 精确匹配**（`toolName` 匹配降级为兜底）。**这是业务审核做「精确挂卡片」的前提，建议列为前置项。**

> ★ **2026-10-14 复核追加**：`callId` 透传**不只是「挂对卡片」的优化，而是并发场景的必需品**（见 §3.6.1）—— 同一步可能同时有多个 ask，按 `toolName` 匹配会**挂错或丢单**。故 **B0 升为 P0**。

#### 3.6.1 并行工具调用 → 同一步多个 ask 并发到达（UI 心智要改）

`packages/core/tools/src/index.ts` L1303–1313，`executionMode()`：

```ts
executionMode(exec: ToolExecutionInput): ToolExecutionMode {
  const tool = this.resolveExecution({...})
  if (!tool?.isConcurrencySafe) return { kind: 'exclusive' }
  try {
    const concurrencySafe: unknown = tool.isConcurrencySafe(exec.arguments)
    return concurrencySafe === true ? { kind: 'parallel' } : { kind: 'exclusive' }
  } catch {
    return { kind: 'exclusive' }   // 抛错 ⇒ exclusive（fail-closed）
  }
}
```

`{ kind: 'parallel' }` 的调用可**与兄弟调用重叠执行**（调度器是 `dsh-agent-loop` 的 **parallel scheduler**，见注释 L275 指向 `.agents/notes/.../2026-07-10-parallel-tool-call-execution.md`）。

**后果**：一个模型 step 里**可能同时发出多个并发工具调用**，其中两个都需审批 → **同时出现 2 个 pending ask**。§3.7 的展示设计默认「一次一个」，需补：

| 缺口 | 现象 | 补法 |
|---|---|---|
| `ToolCard` 内联 | 按 `toolName` 匹配「最近的 running 卡片」→ 并发同工具名时**挂错** | §3.6 的 `callId` 精确匹配（已升 P0） |
| `PermissionAskBar` 兜底条 | **只显示一条** → 并发时**漏掉第二个** | **新增 B4b**：支持 pending **队列/聚合**（`待审核 (2)` + 展开逐条） |
| 多个卡片同时高亮 | 用户不知先批哪个 | **新增 B4c**：只有「当前焦点 pending」高亮，其余显示「等待审核（队列第 2 位）」 |

> ⚠️ 并发审批的**顺序不保证**（parallel scheduler 不承诺 FIFO）。所以**不能**设计成「必须先批 A 才能批 B」—— 每条 ask **独立 settle**。

### 3.6.2 `agent/pre-step`：被低估的第三个接缝（但不是人批通道）

`packages/core/agent/src/runtime-types.ts` L112–119：

```ts
export type PreStepDecision =
  | { kind: 'reject' }
  | { kind: 'enter'; messages: UserMessage[]; startsRequestSeries?: true }
```

调用点 `packages/core/agent-loop/src/agent.ts` L270–288：**每个 step 发模型请求之前** 走该瀑布。

**能力**（原表述只把它当「回合边界标记」，低估了）：

| 能力 | 说明 |
|---|---|
| **进模型前拦截** | 可在「已受理的用户消息」进入模型**之前** `reject` 掉这一步 —— 比 `pre-execute` **更靠前** |
| **改写/注入消息** | `enter` 携带 `messages`，可注入审核提示、护栏说明、「该操作已被拦」的更正 |
| **请求系列控制** | `startsRequestSeries` 可开新的消息系列 |

**⚠️ 但它不是人批通道**：`PreStepDecision` **没有 `ask`**，`preStep` 内部**不 await 人**。硬在此挂人批 = 自己 await 一个长 Promise → 与限制 C 同款风险，且**没有审计对**。

**正确定位**：适合**护栏式拦截 / 改写**（自动、无人）。若要做「用户消息进模型前需人批」，应实现为**轨 2 的单据**（先 `reject` 该 step + 提示用户去审批），而不是在此 await。

> 我们现有的 `approval-store` 正是用 `agent/pre-step` 做**回合边界**（`noteTurn` 换回合清空授权记忆）—— 这是它当前的主要用途，继续保留。

### 3.7 对话页如何展示（「执行到第 3 个工具需要审核并停止」）

这是**用户最关心的部分**，逐条讲清。

#### (a) 服务端到底发生了什么（决定前台能显示什么）

```
第1个工具 ✅ 执行 → 结果进上下文
第2个工具 ✅ 执行 → 结果进上下文
第3个工具 → pre-execute 返回 ask → 挂起（await）
   ↑ 此刻：回合【没有结束】，没有新事件帧，没有流式输出
   ↑ 第3个工具的 tool/call 已经流式出来了（phase=running）
   ↑ 模型停在「等工具返回」，不是「已回复」
（人批通过）→ 第3个工具执行 → 结果进上下文
第4个工具 …
模型产出最终回复 → turn 结束
```

**关键**：挂起期间 **`tool/call` 已发出、`tool/result` 未到**。这正是前端投影里 `ToolCallNode.phase === 'running'` 的状态（`chatProjection.ts` L402–423）。**所以前台不需要新概念** —— 第 3 个工具卡片自然停在「运行中」，我们只是在它上面**加一条审批交互**。

#### (b) 展示方案（三处，按优先级）

**① 工具卡片内联（主入口，P1-C）** —— `ToolCard.tsx` 已有代码

被拦的那个工具卡片（第 3 个），状态显示「等待审核」而不是「运行中」：

```
┌─ 🔒 工具执行  order.export  ──────────────── ⏸ 等待审核 ─┐
│  导出最近一个月老客户续费名单（rows≈2,400）              │
│                                                          │
│  ▸ 参数  { connector: "order-system", rows: 2400 }       │
│  ▸ 结果  等待审核通过…                                   │
│                                                          │
│  ⚠ 命中策略 L3：导出量 ≥ 1000 行需主管审批                │
│  ┌──────────────────────────────────────────────────┐   │
│  │ 业务类型  客户名单导出（order.export）            │   │
│  │ 数据量    2,400 行 ≈ 2.4k 条客户记录              │   │
│  │ 风险      高 · 含手机号 / 身份证字段              │   │
│  │ 预览（前 3 行）                                   │   │
│  │   客户A · 138****1234 · 2026-09-12 续费           │   │
│  │   …（共 2,400 行，已截断）                        │   │
│  └──────────────────────────────────────────────────┘   │
│  [ 本回合允许 ]  [ 仅本次允许 ]  [ 转交主管 ]  [ 拒绝 ]   │
└──────────────────────────────────────────────────────────┘
```

**② 输入框上方兜底条（已存在，P1-C 保留）** —— `PermissionAskBar.tsx`

卡片不在视口 / 用户滚远了时的兜底：

```
⚠  导出最近一个月老客户续费名单需主管审批
   命中策略 L3（rows ≥ 1000）· 仅本次调用生效
                        [ 仅本次允许 ]  [ 禁止操作 ]
```

**③ 回合级状态提示（建议新增，一行）**

在被挂起的**过程组头 / 回合头**上显示一行聚合状态，让用户知道「整个回合在等我」：

```
⏸ 本回合已暂停 · 等待 1 项业务审核     [ 前往处理 → ]
```

> 这一行很关键 —— 用户在第 3 个工具处看到「等待审核」但不知道自己是不是「整轮卡住了」。**agent 回合确实整体挂起**，明确告知可减少困惑。

**(c) 三种「停止」的语义区分（UI 文案必须严格区分）**

| 情况 | 服务端 | 前台文案 | 模型看到 |
|---|---|---|---|
| 等待审核 | promise 挂起，回合未结束 | 「⏸ 等待审核」+ 审批 UI | —（还没结果） |
| 审核拒绝 | `isError` 结果 | 「🚫 已被拒绝」（红） | 「用户拒绝了 order.export」→ 可换做法重试 |
| 审核超时 | 等同拒绝（120s） | 「⏱ 审核超时，已按拒绝处理」 | 「审批被取消/拒绝」 |
| 审批被撤回（abort） | `cancelled` → deny | 「审批已取消」 | 「审批被取消」 |
| 无审批通道 | `unavailable` → deny | 不应出现（我们必有 answerer）；出现即故障 | 「没有可用的审批通道」 |
| 会话被删除/切走 | 请求 abort | 条消失 | deny |

**(d) 多会话并发**

`approval/request` 是 **agent-scoped** 的，answerer 只答它 own 的 agent。前台按 `sessionId` 过滤 pending（现有 `permissionAskBar` / `useApprovalPendings` 已是 `sessionId` 维度）。

**建议**：侧栏会话行显示**待审小徽标**（`AiSidebarApprovals.tsx` 已有骨架但未接数据），让用户知道「另一个会话也在等我批」；收件箱是跨会话的汇总视图。

**(e) 切走 / 刷新 / 重连**

- **切走**：`PermissionAskBar` 的 `sessionId` 变 null 即停止轮询并清空（已实现）。**但 pending 在 DSH 进程里仍然存在** —— 切回来还能看到（轮询会重新取到）。✅
- **刷新页面**：pending 在**进程内 store**，刷新不影响。✅
- **重启 DSH**：pending 丢失（内存态）→ 挂起的 Promise 也没了 → 会话日志里会留下**只有 `approval/asked` 没有 `approval/decided`** 的孤儿对。⚠️ **这是已知缺口**：重启后该工具调用永久停在「运行中」，直到用户重发。
  - **建议**：启动时扫描会话日志里的孤儿 `asked`，在会话里补一条「此审批因重启失效，请重试」的提示条（或标记该工具卡为「已失效」）。**属于健壮性项，建议排二期。**
- **断网/WS 断开**：审批链路走的是 **HTTP RPC 轮询**（`dasep/approval/pending`），不是 WS 流，所以 **WS 断了审批仍可达** —— 这是个好的解耦。但**审批通过后的工具执行结果**要靠 WS 流回来，重连逻辑见 `dsh-chat-resilience.zh.md`。

### 3.8 审核收件箱（离开对话也能批）—— 注意要拆成两个视图（B5a / B5b）

`plugin.zh.md` §2.6 第 22 项要求：**待审列表、详情、批量处理、通过 / 驳回 / 转交 / 加签**。

`src/components/ApprovalCenter.tsx` 目前是**纯本地演示**。建议升级为真实现：

| 区域 | 内容 |
|---|---|
| **列表** | 跨会话汇总；列：业务类型 / 单据 / 金额 / 风险 / 发起人 / 等待时长 / 命中规则；筛选：风险级别、业务类型、会话 |
| **详情** | 完整审核单（§3.3）；参数摘要 + 预览 + 差异；相关会话上下文（跳转到被挂起的工具卡片） |
| **操作** | 通过 / 驳回（必填意见）/ **转交**（选人）/ **加签**（多审） |
| **批量** | 多选 + 批量通过/驳回（**高风险项禁止批量**，逐条确认） |
| **超时与升级** | 倒计时；超时按 `onTimeout: reject`；可配升级到上级（`escalate.to`） |
| **鉴权** | ★ **审核人须持该资产授权**（`plugin.zh.md` §1.8）；越权审核**直接拒绝 + 审计** |

**与对话页的关系**：收件箱是**同一批 pending 的另一个视图**（读同一个 RPC、同一个 `respond`）。两者**幂等**：在收件箱批了，对话页的条立刻消失（下一轮轮询）；反之亦然。

> ★ **2026-10-14 复核修正 —— 收件箱要拆成两个视图**（因为限制 C 的「双轨」，§3.10）：
>
> | | **B5a · 轨 1 视图**（回合内 pending 的跨会话汇总） | **B5b · 轨 2 视图**（业务单据状态机）★ 真工作量 |
> |---|---|---|
> | 数据源 | `dasep/approval/pending`（进程内 store） | `dasep-approval` 的**业务单据表**（持久） |
> | 能做什么 | 通过 / 驳回 / **转交**（但回合仍挂着） | 通过 / 驳回 / **转交 / 加签 / 倒计时 / 升级 / 批量**，全套 |
> | 超时 | 短（120s，超时=拒绝） | 长（策略 `timeoutMinutes`，可到小时/天） |
> | 离机审批 | ⚠️ 能批，但批完的回合还在挂 | ✅ 完全支持（回合早已正常结束） |
> | 重启影响 | ⚠️ 丢 pending → 孤儿 `asked` | ✅ 免疫（单据已持久化） |
>
> **「4 小时超时 / 转交 / 加签 / 升级」这些能力全部属于 B5b**（轨 2）—— 早期把它们写在「一种收件箱」里是靠不住的。

### 3.9 多通道注册式回答器（架构亮点，别做丢）

`plugin.zh.md` §2.6 第 22 项与 §2.3 强调：**「注册式回答器 —— 它定义插槽，不知道谁会来填」**，这是**无环依赖**的关键。

落到 vendor：`approval/request` 瀑布上**可以挂多个回答器**，用 `next()` 串联：

```
dasep-approval（本地收件箱 / 对话页）  ← 本机在线时优先
    ↓ next()
dasep-connector-oa（泛微 / 蓝凌 外部 OA）
    ↓ next()
dasep-channel（IM：企微 / 钉钉 / 飞书 卡片审批）
    ↓ next()
（无人应答）→ unavailable → deny
```

**注意 vendor 的语义**：瀑布的**兄弟顺序不是优先级机制**（README 明写 *"sibling listener order is not a policy-priority mechanism"*）；要靠 `next()` 显式串联。我们现有的 `host/dasep-approval.ts` 用了 `prepend: true` 且**不 next**（直接接管），这在**单回答器**时正确；将来加 IM/OA 回答器时，要么改成**显式 next 链**，要么让每个回答器**按「是否 own 这个请求」自行判断**。

#### ⚠️ 由 `never` 语义派生的一个安全提示（原文档未提）

`never` 策略下**所有 ask 直接 `rejected`，回答器根本不会被调用**。这与「总是允许」是**两回事**，但组合起来有个坑：

- 若用户在设置里把某连接器配成「**总是允许**」（策略层 pass）→ 引擎不再产生 ask → 不走 approval 通道 → ✅ 无冲突；
- 但若会话 policy 是 `never`（无人值守），而策略引擎**仍**产生 `ask` → vendor 直接拒绝 → **模型看到「被拒」而不是「无人值守放行」**。

**结论**：无人值守场景要「放行」，必须让**策略引擎返回 `allow`（不是 `ask`）**，不能指望 `never` 帮我们放行。**建议在 B1 的策略产物里明确区分「决策=allow」与「决策=ask 但环境无人」**（落地为 **B13**）。

### 3.10 ⭐ 双轨：回合内同步审批 vs 回合外单据审批（限制 C 的解法）

#### (a) 为什么必须分两轨

`ctx.approval.request()` **必须在「已开启的回合」内调用**（硬校验，见 §5.1）。这直接把「长时间业务审批」判了死刑：

| 早期设想 | 为什么冲突 |
|---|---|
| 超时 4 小时 | 回合要**开 4 小时**才能挂住这次 ask；期间会话无法复用；DSH 重启即孤儿 |
| 转交 / 加签（多人、跨时段） | 同一回合里**不可能**等多人依次处理 |
| 离开会话后仍可批 | **可以批**（pending 在进程 store），但**批完的回合还挂着**，用户可能已换话题 |

#### (b) 两条轨的职责

```
┌─ 轨 1 · 回合内「同步审批」（vendor 原生，已通） ────────────────────────┐
│  适用：秒级~分钟级的人在场快速批（"这个导出要不要放行"）                 │
│  语义：工具调用 await 住，回合保持开启，批完【立即续跑】                 │
│  超时：短（现有 120s 合理）—— 超时=拒绝，回合继续，模型换做法            │
│  实现：pre-execute ask → approval/request → 现有管道（§3.1 的 A 层）     │
│  缺点：回合被占住；重启留孤儿（§3.7(e)）                                 │
└────────────────────────────────────────────────────────────────────┘

┌─ 轨 2 · 回合外「异步单据审批」（我们自建，vendor 无此能力）★ ────────────┐
│  适用：小时级~天级、需转交/加签/多人会签、离机审批                       │
│  语义：工具调用【立即返回】一个「已提交审核」结果（isError=false，       │
│        内容=单据号），回合【正常结束】；审批走我们自己的单据状态机        │
│  续跑：批准后由【新的回合】重新发起该工具调用 —— 「单据 + 重放」          │
│  实现：dasep-approval 的业务单据表（【不走】vendor approval 通道）        │
│  优点：回合不被占；天然免疫「重启丢 pending」；支持任意时长/多人/转交     │
└────────────────────────────────────────────────────────────────────┘
```

> **一句话**：**「挂起」只适合秒/分钟级；小时级以上的业务审批必须走「单据 + 重放」。**
>
> ★ **轨 2 不是「优化项」而是「必需项」** —— 因为审批天然会**跨天 / 关机 / 重启**（用户已明确这是真实场景）。**单据必须持久化**、状态机必须能**跨进程恢复**，详见 **§3.13**（持久化与恢复专章）。轨 2 若不落盘，等于没做。

#### (c) 轨 2 的续跑细节（关键，别做错）

1. 工具（连接器动作）判定需人工审批 → **不**返回 `{kind:'ask'}`，而是由**工具自己（或其包装层）**创建业务单据，并**返回正常结果**（非 error）：
   ```json
   { "status": "pending-approval", "ticketId": "AP-2026-1014-001", "message": "已提交业务审核" }
   ```
2. 模型收到该结果，**知道**「已提交审核、等结果」，可自然收尾回复（「已提交审批，单号 AP-xxx」）→ 回合正常 `turn/end`；
3. 审批人在**收件箱**（或 IM / OA）处理，状态机 `pending → approved / rejected / transferred`；
4. 批准后：系统向该会话**注入一条用户消息**（「审核单 AP-xxx 已通过，请继续执行原操作」）+ 可重放的参数摘要；**新回合**里模型重新调工具 —— 此时策略引擎查到「该单据已批」，直接 `pass`（或一次性 `grantToken` 放行）；
5. 审计：单据状态流转落 `dasep-audit`，与 vendor 的 `approval/asked|decided` **分属两套，不要混**。

> ⚠️ **为什么不让「新回合自动重放」**：自动重放等于**绕过用户** —— 用户可能已经不想做了，或上下文已变。**注入消息让模型决定**才是安全的（也符合 vendor 对 `setPolicy` 投 `user-approval` 消息的同款思路）。

#### (d) 分流规则（产品要拍板）

**建议按「预计处理时长」分流**：**< 2min → 轨 1**（当场批）；**≥ 2min、需转交/加签/离机 → 轨 2**（单据）。

### 3.11 子 agent（子智能体）的审批：vendor 层面**不支持**（限制 D 的解法）

被委派的子 agent 的审批被**钉死为 `never`** —— 它的任何 `ask` 都在咨询应答者**之前**确定性 `rejected`。源码与决策依据见 §5.4。

| 场景 | vendor 现状 | 对策 |
|---|---|---|
| 主 agent 调业务工具需审核 | ✅ 正常（轨 1 / 轨 2 均可） | 按本方案 |
| **子 agent 调业务工具需审核** | ⛔ **不可能弹给人** | 见下三条 |
| 子 agent 沙箱提权 | ⛔ 同上（`never` 优先于围栏） | 放宽必须**在父级一侧**做 |

**三条可行对策**（按推荐度）：

1. **父级闸门（推荐）**：子 agent **不产生**业务审核 ask。改为**在父 agent 派生 subagent 的那次工具调用**（`tool-subagent` / spawn）上审核 —— 「要派一个能调订单系统的子 agent」这件事本身需人批；子 agent 内部按**已授予的范围**自主运行。
2. **子 agent 单据化（轨 2）**：子 agent 内部需审批时**立即返回「已提交审核」**（不发 ask），单据交给父会话 / 收件箱；批准后由父级重新委派或继续 follow-up。vendor 原文也给了这个方向：「放宽的决定始终属于父级一侧（先放宽父会话，再重新委派或继续 follow-up）」。
3. **不派子 agent**：业务审核密集的流程**只走主 agent**（主 agent 的 ask 是通的）。

> ⛔ **不要做的事**：别指望「子 agent 的 ask 冒泡到父会话 UI」—— vendor 明确把这条路列为**「延后」**，且需要父链所有权 + 发起 spawn 的 `callId`，**当前不存在此能力**。

### 3.12 ➕ vendor 的 Auto review（模型即审核员）—— 现成参考实现

`packages/experimental/auto-review/`（`dsh-experimental-auto-review`，**随 DSH 安装但默认关闭**，Web 侧栏可开）。它的机制**与业务审核高度同构**，是 vendor 给出的「审批」第二形态：

| 维度 | Auto review 的做法 |
|---|---|
| **闸门位置** | `tools/pre-execute`（**置前 listener**，`prepend`）—— 与我们的策略闸门**同一接缝** |
| **谁判** | **模型**（reviewer）：用当前 agent 的 provider/model，**每次工具调用前**审查一次 |
| **判什么** | 按**实际效果**分类（不按名称/声称意图）：`low`（放行）/ `medium`（需人批）/ `high`（拒绝） |
| **拒绝后** | ★ **当会话审批策略为 `ask` 时，复用同一条 `ask` 缝隙转人工审批**（理由 `Auto review denied tool "<name>"`） |
| **`never` 下** | 最终拒绝（不弹人） |
| **粒度** | **每个原生调用 + 已开始的 PTC inner call**；**不提供按工具名豁免、不做缓存 grant、重复调用也重新审查** |
| **审计** | 走既有 `approval/asked|decided`；**风险与 reviewer trace 不持久化** |
| **失败路径** | reviewer 响应不合法/技术失败 → **具体错误使调用失败**，**绝不执行** body；与策略拒绝**文案可区分** |
| **安全立场** | 「实际效果不明确或超出已确立范围时**按拒绝处理**」；「直接父级指令**不能**覆盖 human 限制」 |

**四点可直接借鉴**：

1. **「模型预审 + 人工兜底」是 vendor 认可的模式**：策略引擎先判（规则命中 → `ask`）→ 规则**不确定**时让**模型预审**给风险级别与理由 → **再由人批**。这正好补上 §3.2「L4 风险默认」判定粗糙的问题 —— **模型预审可替代/增强 L4**。
2. **风险分级 `low / medium / high` 可直接映射五动作**：`low → pass`、`medium → approve`、`high → block`。**不必自创风险词表**。
3. **它「不缓存 grant」是安全优先的取舍**，而业务审核**需要**「总是允许」（§3.5）—— 方向相反。⇒ 我们的「持久例外」**必须是策略层的显式用户动作**，不能悄悄缓存。
4. **「reviewer 失败」与「策略拒绝」必须文案可区分**（vendor 专门讨论了这一点）。业务审核同理：**「不满足审核条件而拒绝」与「审核系统故障」必须可区分**，否则用户不知道该找谁。

**能否直接复用**：

| 选项 | 评估 |
|---|---|
| **直接开启 Auto review** | ⚠️ 它解决「**Full access 安全兜底**」（防乱删乱泄），**不是**「**业务合规审核**」（谁批、批什么单据、留什么痕）。**语义不同，不能替代**：它不发单据、不记业务字段、不支持转交/加签 |
| **抄它的架构（推荐）** | ✅ `reviewer + 复用 ask 缝隙 + 风险分级 + 失败可区分` 这套骨架正是 `dasep-business-gate`（B1）可直接借鉴的；差别只在判据（我们=业务策略，它=通用安全效果） |
| **两者并存** | ✅ Auto review 管**系统安全兜底**，`dasep-business-gate` 管**业务合规**，二者**在 pre-execute 上合流**（B2 的 meet）—— 注意**别各自 ask**（风险 #1） |

### 3.13 ⭐ 审批会**跨天 / 关机 / 重启 / 升级** —— 持久化与恢复（硬需求）

> 用户原话：*「注意审批可能跨天，电脑重启等场景」*。**这是本方案的硬约束，不是健壮性加分项。**
> 现实：财务导出要等主管第二天上班批；外勤提交的单子要等总部批；用户晚上关机。**「等人」的时间尺度天然是小时~天级，而电脑不保证一直开着。**

#### (a) 一个必须先接受的事实：**任何"挂起"都不可能跨重启**

| 层 | 跨重启后还剩什么 | 结论 |
|---|---|---|
| **回合（turn）** | ❌ 进程内存态 + 半开的 Promise **全丢** | 挂起的 `await` **必然**断 |
| **WS 流** | ❌ 连接断 | 重连重传快照（`dsh-chat-resilience.zh.md`） |
| **pending store** | ❌ 进程内内存 | 丢（现 `approval-store.ts` 是内存表） |
| **会话日志** | ✅ 落盘（`sessions/<k>/session-<uuid>/`） | 留下孤儿 `asked`（无 `decided`） |
| **我们的业务单据** | ✅ **必须落盘**（本方案新增） | **唯一能跨重启的载体** |

**⇒ 铁律：跨天审批的唯一实现方式是「轨 2 · 单据持久化 + 重放」（§3.10）。** 不要把轨 1 的挂起回合硬撑到跨天 —— 用户一关机就丢，而且**会话在此期间被永久占住**（不能发新消息，见限制 C）。

> ⚠️ **这正是用户这条提示的价值**：它把 §3.10 的「双轨」从「优化」升级为「**必需**」。轨 2 不是可选项。

#### (b) 业务单据的**持久化落点**（要拍板）

| 方案 | 落点 | 优点 | 缺点 | 建议 |
|---|---|---|---|---|
| **A · 本地 sqlite** | 复用 `dasep-store-sql` / `main.db` 的新域（如 `unit='business_approval'`） | 与现有存储一致；事务/索引现成；离线可用 | SaaS 模式下云端看不到（见 §3.14 数据主权） | ✅ **本地模式默认** |
| **B · 单据文件（JSON）** | `<dasep home>/approvals/<ticketId>.json` | 极简、可人工排查、跨版本稳 | 无索引/查询弱、并发写要自己加锁 | ⚠️ 仅作**过渡**或 A 的镜像导出 |
| **C · 管控面（云端）** | `control-plane` 元数据域 | 多端同步、离机审批、审计权威 | 离线不可用；**单据含业务摘要 ⇒ 云端可见性需合规评估** | ✅ **SaaS 模式默认**（+ 本地缓存） |
| **A+C 双写** | 本地 sqlite 权威 + 云端镜像 | 离线可用 + 多端同步 | 冲突解决复杂（云端 vs 本地谁赢） | ★ 推荐终态：**本地权威、云端镜像、冲突以版本号收敛** |

**单据持久化的必备字段**（在 §3.3 `BusinessApprovalTask` 基础上补）：

```ts
interface PersistedApprovalTicket {
  ticketId: string                    // 稳定 id（跨重启不变；≠ callId）
  tenantId: string                    // 商户/租户（§3.14）
  sessionId: string
  createdAt: number
  expiresAt: number                   // 绝对时间戳（不是"剩余时长"！见 (d) 时钟）
  /** 续跑所需的最小上下文（重放的关键，见 (c)） */
  resume: {
    connectorId: string
    action: string
    args: unknown                     // ⚠️ 脱敏后的参数摘要 + 可重放的原始参数（加密落盘）
    callId?: string                   // 原 callId（仅同一次 DSH 生命周期内有意义）
  }
  status: 'pending' | 'approved' | 'rejected' | 'transferred' | 'expired' | 'resumed' | 'superseded'
  /** 幂等：重放去重键 */
  idempotencyKey: string
  /** 决策留痕（谁、何时、意见） */
  decisions: Array<{ by: string; at: number; outcome: string; comment?: string }>
  /** 状态机版本（乐观锁，防双写覆盖） */
  revision: number
}
```

#### (c) **续跑上下文重建**（重启后如何接着干）—— 这是最容易做错的地方

重启后回合没了，但单据还在。审批通过时的续跑**不能**假设原回合还在：

1. **单据状态流转**：`pending → approved`（落盘，`revision++`）。
2. **找到它的会话**：用 `sessionId` 打开/恢复会话；**若会话已被删除** → 单据转 `superseded`，提示用户（不要静默丢弃）。
3. **重建续跑**：**注入一条系统/用户消息**到该会话 ——
   ```
   [审批结果] 单据 {ticketId}（导出当天订单）已由 {approver} 于 {time} 通过。
   请重新执行该操作。
   ```
   → 模型**重新发起**那次工具调用（此时 `pre-execute` 会命中「**已有通过单据**」的短路规则 → `pass`）。
   **⚠️ 不要自动重放工具调用**（风险 #18：环境已变 → 可能重复副作用）。
4. **幂等保护**：`idempotencyKey`（= `ticketId` + 参数指纹）落一条「已完成」标记；若模型重试时发现**已有同键的通过单据**，**本次直接 `pass` 且不重复建单**。
5. **凭据/Token 可能已过期**：跨天后 `credentialRef` 对应的 token 可能失效 ⇒ 续跑失败要**归因到「凭据过期」**（文案可区分，见 §3.12 借鉴点 4），提示用户重新登录，**而不是**报「审批失败」。

> **对比 Auto review**：vendor 的 reviewer「**不缓存 grant、重复调用也重新审查**」（§3.12）。业务审核**相反** —— 通过的单据必须能**被再次认领**，否则跨天场景无法续跑。这又是一个「它管安全兜底、我们管业务流程」的分野。

#### (d) 三个跨天特有的坑

| 坑 | 现象 | 对策 |
|---|---|---|
| **系统时钟跳变 / 时区** | 存「剩余 4 小时」在重启/休眠/改时区后算错 | **存绝对时间戳 `expiresAt`**；比较时用单调钟（uptime）做跨重启校正；展示按用户本地时区 |
| **休眠（不是关机）** | 进程还在，但定时器被 OS 冻结 ⇒ 超时定时器不触发 | 超时判定**不在内存定时器里算**，改为**读取时惰性判定**（`now > expiresAt` ⇒ `expired`）+ 启动时扫描；定时器只做「提前提醒」 |
| **版本升级（DSH / DASEP 升级）** | 单据 schema 变了；旧单据读不出 | 单据带 `schemaVersion`；升级时**迁移脚本**（前向兼容读，未知字段保留）；DSH 升级导致 vendor 事件格式变化时，**我们的单据表自持**、不依赖 vendor 存储 |

#### (e) 「孤儿审批」的对账（轨 1 与轨 2 分开处理）

| 对象 | 重启后 | 处理 |
|---|---|---|
| **轨 1 的挂起 ask** | ❌ 必成孤儿（`asked` 无 `decided`） | B11：启动扫描会话日志，补一条「审批因重启失效，请重试」提示条 / 标记工具卡失效。**只能如此**（回合已不可恢复） |
| **轨 2 的业务单据** | ✅ 完好 | 启动时**扫全部非终态单据**，按 `expiresAt` 惰性过期；到点的通知发起人；`approved` 未续跑的**补触发续跑提示**（不自动重放） |

#### (f) 对落地清单的影响

- **B5b** 必须含**持久化层**（否则轨 2 是假的）。
- **B11** 明确为「**轨 1 孤儿对账**」，不再笼统说「重启丢审批」。
- **新增 B16**（见 §四）：单据持久化 + 状态机恢复 + 惰性超时 + 幂等。

---

### 3.14 ⭐ 商户 / 级别（租户 · 部门 · 用户）多级下的审核

> 用户原话：*「还包括商户/级别 提示词、技能、连接器」*。含义：**同一套审核策略，要能按商户（租户）和层级分别配置与执行** —— 不仅是「审什么」（O1–O4），还有「**谁定规则、谁来批、看得到什么**」。

#### (a) 主体层级：直接复用现有模型，不新造

`plugin.zh.md` §8 已定义：**主体 = `租户 → 部门 → 用户`**（角色是正交标签）；客体 = 统一 `AssetRef`。

```
租户（商户 / tenant）
 ├─ 部门 A
 │   ├─ 用户 a1
 │   └─ 用户 a2
 └─ 部门 B
     └─ 用户 b1
角色（正交标签）：管理员 / 主管 / 销售 / 只读访客 …
```

**业务审核策略是 `(主体, 客体, 动作) → 决策` 的函数**，其中：
- **主体** = 发起人所在的 租户/部门/用户（+ 角色）
- **客体** = `AssetRef`（连接器实例 / 技能 / 提示词包 / 角色包）
- **动作** = `connectorId.action`（如 `order-system.export`）

#### (b) 策略真源的层级与**覆盖规则**（必须定死）

| 层 | 谁配 | 例 | 优先级 |
|---|---|---|---|
| **平台默认**（出厂） | DASEP 官方 | 「所有导出默认 `approve`」 | 最低（可被下位覆盖） |
| **商户/租户级** ★ | 租户管理员 | 「本商户订单导出 **免审**（内部数据）」 | 覆盖平台默认 |
| **部门级** | 部门主管（若授权） | 「销售部的客户名单导出需主管批」 | 覆盖租户级 |
| **用户级 / 例外** | 管理员或用户自己（受控） | 「张三已获批，导出免审（至 12-31）」 | 最高 |

**覆盖规则**（沿用 `rbac` 的 `deny 优先` 精神，但审批要**更保守**）：

> **★ 审批策略的覆盖不能用「后者胜」——必须「更严者胜」（与 `permission-model.zh.md` §7.2 的 meet 同源）。**
> 即：`末位 = 最严(min) = {block > approve > redact/limit > pass}`。租户说免审、部门说要审 ⇒ **要审**。
> **唯一例外**：**用户级的「显式例外」**（管理员签字授权的 `expiresAt` 例外，§3.5 第四档）可**放宽** —— 因为它是**有人负责的显式动作**，不是配置漂移。
> **deny（`block`）永远不可被下位放宽**（安全底线）。

> ⚠️ 这与 `rbac` 的「部门默认 → 用户覆盖」**方向相反**（rbac 是用户级可放宽，审批是用户级不可放宽、只有**显式例外**可放宽）。**两套覆盖规则不能共用一段代码**，否则会出现「用户悄悄把审批关了」的合规事故。

#### (c) **审核人解析**（谁来批 —— 多级下的关键）

一条规则只说「需 `approve`」，**谁**来批要独立解析：

```yaml
approvers:
  # 按"最靠近该单据"的层级解析，逐级上溯
  - match: { asset: { kind: connector, id: 'order-system' }, action: 'export' }
    resolve: department-manager      # ← 发起人所在部门的"主管"角色
    fallback: tenant-approver        # 部门没配主管 → 租户级审批人
    escalate: { after: '2h', to: 'tenant-director' }   # 2h 未批 → 升级
    timeout: '24h'                                    # ← 跨天！不是 4h
    onTimeout: reject
```

**解析顺序（定死）**：
1. **规则指定的角色**（如 `role:sales-manager`）→ 在该**发起人的部门**里找；
2. 找不到 → **上溯到租户**；
3. 仍找不到 → **租户管理员兜底**；
4. 都没有 → **fail-closed：转 `unavailable` → 拒绝**，并**高优提示管理员「审批人未配置」**（不能静默卡死）。

**审核人鉴权（必要条件）**：审核人**必须持该资产的授权**（`plugin.zh.md` §1.8 第 ⑩ 条）—— 「让张三批订单导出」要求张三**自己有**订单系统授权。越权审批**直接拒绝 + 审计**。

#### (d) 跨租户隔离（SaaS 模式的安全底线）

| 项 | 规则 |
|---|---|
| **单据可见性** | 单据带 `tenantId`；**收件箱查询强制按 `tenantId` 过滤**（`filterVisible` 同款），**绝不允许跨租户可见** |
| **单据不可被跨租户认领** | 即使拿到 `ticketId`，`respond` 也要校验 `tenantId` 匹配当前主体 |
| **数据主权** | SaaS 模式下单据落哪要合规评估（§3.13(b) 方案 C 的风险点）：**单据含业务摘要**，云端可见性需与客户约定 |
| **本地模式** | 无租户概念（单机单用户）⇒ `tenantId = 'local'`，与 `plugin.zh.md` 的 `tier: 'local'` 一致 |
| **多 Profile（单机多用户）** | `plugin.zh.md` §7 的「单机可建多个独立 Profile」⇒ 每个 Profile 独立的单据库与策略，**互不可见** |

#### (e) 与「提示词 / 技能 / 连接器」的交汇点

把这节和 §1.6.2 拼起来就是完整答案：

| 对象 | 谁来配规则 | 谁来批 | 作用域 |
|---|---|---|---|
| **连接器实例**（O1/O2） | 租户管理员 / 部门主管 | 部门主管 → 租户 | 租户/部门 |
| **技能**（O2） | 租户管理员 | 租户管理员（或指定角色） | 租户 |
| **提示词包**（O2） | 租户管理员 | 租户管理员 | 租户 |
| **模型回复**（O3） | 租户管理员 | 部门主管 / 租户 | 租户/部门 |

**⇒ 结论：租户/部门维度是「策略表的一个字段」，不是新一套系统。** 落地时**只需**保证：
1. 策略求值的输入带上 `tenantId / deptId / userId / roles`；
2. 策略真源支持**分层叠加 + 更严者胜**；
3. 单据带 `tenantId`，查询/应答**强制过滤**。

#### (f) 对落地清单的影响

- **B1（策略引擎）** 的输入签名要带主体上下文；真源要支持**分层叠加**。
- **新增 B17**：审核人解析（角色 → 部门 → 租户 → 管理员兜底 → fail-closed）+ 审核人鉴权。
- **B5b / B16** 的单据表要带 `tenantId` 且查询强制过滤。

---

## 四、落地清单（建议顺序）

| 序 | 做什么 | 关键点 | 规模 | 依赖 |
|---|---|---|---|---|
| **B0** | **`callId` 透传**（**P0**）：`host/dasep-approval.ts` 存 `req.callId`；`ApprovalAskView` 加 `callId?`；前端 `ToolCard` / `useApprovalPendings` 改**按 callId 精确匹配**（toolName 兜底） | 小 | ★ P0 | — |
| **B1** | **业务审核策略引擎**：新增 `dasep-common/src/business-approval/`（四层匹配 + 五动作判定，纯函数）；策略真源：本地模式用 `config/business-approval-policy.json`，云端模式走 `control-plane` #10 域 | 中 | 中 | — |
| **B2** | **合流点**：`tools/pre-execute` 上把「系统权限矩阵」与「业务审核策略」**meet 合并**成单决策；多 `ask` 去重成一条理由 | ★ 关键，别让两家各自 ask | 中 | B1 |
| **B3** | **审核单扩展**：`approval-store.ts` 的 `ApprovalAskView` → 增加 §3.3 字段；`askForApproval` 支持 `task` 载荷；`registerPolicyAsk` 扩展为「登记整张单据」 | 中 | 中 | B0 |
| **B4** | **对话页三处展示**：① `ToolCard` 内联审批（升级为完整审核单渲染）② `PermissionAskBar` 保留兜底 ③ **新增回合级「已暂停」提示行** | 中 | 中 | B3 |
| **B4b** | **pending 队列化**：同一回合多个 ask 不再互相覆盖，按 `callId` 排队 / 全部可见（N3 并行调用的必然后果） | 中 | 中 | B0 |
| **B4c** | **并发聚合 UI**：同一 step 的多个 ask 折叠成「N 项待审」，避免连弹 N 个条 | 中 | 中 | B4b |
| **B5a** | **轨 1 视图**：审核收件箱 `ApprovalCenter.tsx` **仅呈现回合内 pending**（列表 / 详情 / 倒计时）；**不含**转交、加签、跨会话历史 | 中 | 中 | B3 |
| **B5b** | **轨 2 单据状态机 + 续跑**：回合**外**生成/处理单据（转交 / 加签 / 批量 / 长期停留）；通过后**重放**工具调用或注入消息续跑（§3.10 五步） | 大 | ★ 大 | B3 |
| **B6** | **`post-execute` 结果侧审核**：`redact` / `limit` / 「数据敏感需审」落到 `block` / `accept+content` | 中 | 中 | B1 |
| **B7** | **授权粒度扩展**：「本会话内同类」+「总是允许（持久规则）」；设置页可查看/撤销 | 中 | 中 | B1 |
| **B8** | **审计对齐**：复用 vendor 免费送的 `approval/asked` + `approval/decided`；额外把 `source` + `revision` + 单据摘要送 `dasep-audit` | 小 | 小 | B3 |
| **B9** | **注册式回答器**：IM（`dasep-channel`）/ 外部 OA（`dasep-connector-oa`）各自注册；改 `dasep-approval` 为 `next()` 链 | 中 | 中 | B5a |
| **B10**（二期） | **回合末审核模型回复**（C 层）：需自建接缝，风险高 | 大 | 大 | — |
| **B11**（健壮性） | **轨 1 孤儿审批对账**：启动扫描 `asked` 无 `decided` 的会话，补「审批因重启失效，请重试」提示条 / 标记工具卡失效 | 小 | 小 | — |
| **B12** | **子 agent 审批策略**：vendor 把子 agent 审批**钉死 `never`**（§1.5 限制 D）⇒ 不能指望 ask 冒泡。二选一：①**父级闸门**（在 spawn/delegate 调用本身上审）②**子 agent 单据化**（轨 2） | 中 | 中 | B2 |
| **B13** | **无人值守语义区分**：B1 的策略产物必须**显式区分**「决策=`allow`」与「决策=`ask` 但环境无人」；`never` 下 ask 一律被拒，**不会**替你放行（§3.9） | 小 | ★ 小 | B1 |
| **B14** | **借鉴 Auto review 骨架**：模型预审（风险 `low/medium/high`）增强 §3.2 的 L4 判定；「审核器故障」与「策略拒绝」文案必须可区分（§3.12） | 中 | 中 | B1 |
| **B15** | **资产维度策略键**：把 L1 的键从「连接器实例」泛化为**任意 `AssetRef`**（技能 / 提示词包 / 角色包 / 连接器），使 O2 类审核复用同一张策略表与管道（§1.6.2） | 中 | ★ 中 | B1 |
| **B16** | **单据持久化与恢复**（★ 跨天/重启的**硬需求**，§3.13）：单据落 sqlite（本地权威）/ 管控面（SaaS 镜像）；`schemaVersion` + 迁移；**绝对 `expiresAt` + 读时惰性过期**；启动扫非终态单据；`idempotencyKey` 幂等；续跑走**注入消息**（不自动重放）；凭据过期归因分离 | 大 | ★★ 大 | B5b |
| **B17** | **审核人解析 + 多级策略叠加**：策略输入带 `tenantId/deptId/userId/roles`；真源**分层叠加 + 更严者胜**（用户级仅**显式例外**可放宽）；审核人解析 角色→部门→租户→管理员兜底→fail-closed；审核人鉴权；单据 `tenantId` 强制过滤（§3.14） | 大 | ★ 大 | B1 |

**最小可用路径**：**B0 → B1 → B2 → B3 → B4**（轨 1 完整体验：「第三个工具需审核并暂停 → 通过后继续」）→ **B16 + B5b**（轨 2：跨天/重启真正可用，**这是业务审核的价值所在**）→ **B17**（多级/商户）→ **B15**（资产类）→ **B12**（子 agent，视产品是否需要）。

> **轨 1 / 轨 2 不可混做**：B0–B4 只解决**回合内**同步审批（秒级~分钟级）。一旦涉及**转交 / 加签 / 跨会话 / 跨天 / 关机重启**，必然落到轨 2（**B5b + B16**），且**不能**依赖 `ctx.approval.request()` 挂着不放 —— 机制上做不到（§1.5 限制 C、§3.10、§3.13）。
>
> **★ 若产品明确要求「跨天审批」**（用户已确认这是真实场景），则 **B16 不是可选项**，应提到与 B4 同级的必做项；B5b 也只是 B16 的 UI 外壳。

---

## 五、风险与坑（提前规避）

| # | 风险 | 后果 | 对策 |
|---|---|---|---|
| 1 | **多源各自 `ask`** | 同一次调用弹两次（历史上已发生过：`approval/asked` ×2 / `decided` ×1） | B2 的 meet 合并是**不变量**，不是优化项 |
| 2 | **在 `pre-execute` 改写参数做 redact** | vendor **明禁**（*"Input rewriting is excluded"*） | `redact` / `limit` 只能落到 `post-execute` 或工具内 |
| 3 | 把「模型回复审核」当成一期能做 | vendor **无此接缝**，硬做要动循环 | 一期只做 A/B 层；C 层明确标二期 |
| 4 | 审核单里塞原始数据 | 违反 L-5「原始报文明文不落盘」+ 数据泄漏面 | 只存摘要 + 前 N 行预览 + `truncated` |
| 5 | 把「总是允许」寄望于 approval 通道 | vendor 只有 `allowed-once`，永远等不到持久授权 | 持久授权落**策略层**，带 `expiresAt` 可撤销 |
| 6 | 前台「按工具名匹配」审批挂错卡片 | 连调同一工具时张冠李戴 | B0：改用 `callId` 精确匹配 |
| 7 | 重启 DSH 丢 pending | 会话留下孤儿 `asked`，工具卡永久「运行中」 | B11 启动补偿；或明确文档化 |
| 8 | 超时默认值（现 120s）对业务审核太短 | 「导出名单」类人工审批 2 分钟不合理 | 业务单据用策略里的 `timeoutMinutes`（§1.8 示例是 `4h`）；**系统提权保留短超时** —— 两者超时策略要分开配 |
| 9 | 回答器用 `prepend` 且不 `next()` | 加 IM/OA 回答器后它们永远收不到请求 | 改 `next()` 链；或按 own 判断 |
| 10 | 审核人越权审批 | 合规事故 | 审核人鉴权（持该资产授权）+ 审计（`plugin.zh.md` §1.8） |
| 11 | 把业务策略写进 `permission-matrix.json` | 违反 `config.zh.md` §6.5（A 类不落本地文件） | **两份文件**，权威源分离 |
| 12 | **以为审批能挂着跨越长等待**（轨 2 思路套进轨 1） | `ctx.approval.request()` 在回合内，超时（现 120s）即 `unavailable`；业务单「等 4 小时让人从 OA 批」机制上**做不到** | 长等待一律走**轨 2**（单据 + 重放），见 §3.10 |
| 13 | **无人值守时以为 `never` 会放行** | `never` 下所有 ask 直接 `rejected`，回答器**根本不被调用** ⇒ 模型看到「被拒」 | 无人值守要放行 ⇒ 策略引擎必须返回 **`allow`**（B13） |
| 14 | **指望子 agent 的 ask 冒泡到父会话** | vendor 把子 agent 审批**钉死 `never`** ⇒ 子 agent 内的 ask 永远被拒，用户在界面上**什么都看不到** | B12：父级闸门 或 子 agent 单据化；**不要**改 vendor |
| 15 | **并发 step 里多个 ask 互相覆盖** | 只显示最后一个 pending，其余静默丢失（审批悬挂、回合卡死） | B4b/B4c：pending 队列化 + 并发聚合 |
| 16 | 把 `post-execute` 当人批通道 | 该接缝**只有** `accept`/`block`，**无 `ask`** ⇒ 写了也不弹窗 | 结果侧审核只能**自动**（`redact`/`limit`/`block`）；要人批必须回到 `pre-execute`（§3.4.1） |
| 17 | Auto review 与业务审核**各自 ask** | 同一次调用弹两次（= 风险 #1 的翻版） | B2 的 meet 是唯一合流点；B14 复用骨架但**不新增 ask 源** |
| 18 | 轨 2 续跑**自动重放**工具调用 | 审核期间环境已变（文件被改、单据已提交）⇒ 重放可能造成**重复副作用** | 默认**注入消息让模型决定**是否重试（§3.10 第 4 步）；自动重放仅限幂等工具且需显式开启 |
| 19 | **单据只存内存**（轨 2 做成假的） | 跨天/关机/重启后单据全丢 ⇒ 用户以为在等审批，其实早没了 | B16：单据**必须落盘**；启动作业扫非终态单据（§3.13） |
| 20 | **用「剩余时长」表示超时** | 休眠/重启/改时区后算错（可能永远不过期或立刻过期） | 存**绝对 `expiresAt`**；超时**读时惰性判定**；内存定时器只做提前提醒（§3.13(d)） |
| 21 | **续跑时假设原回合还在** | 重启后原回合已消失 ⇒ 找不到挂起点、静默丢弃单据 | 续跑 = **重建上下文**：按 `sessionId` 恢复会话 + **注入消息**；会话已删 ⇒ 转 `superseded` 并提示（§3.13(c)） |
| 22 | **跨天后凭据/Token 已过期**，却报「审批失败」 | 用户不知道该重新登录，反复点审批 | 续跑失败要**归因到凭据过期**，与「审批被拒」文案区分（§3.12 借鉴点 4 / §3.13(c) 第 5 步） |
| 23 | **审批策略覆盖用「后者胜」** | 部门说「要审」、租户说「免审」⇒ 若按后者则**悄悄把关掉了**（合规事故） | 审批覆盖一律**更严者胜**（meet）；**仅显式用户例外**可放宽；`block` 不可被下位放宽（§3.14(b)） |
| 24 | **单据未按 `tenantId` 过滤** | SaaS 下 A 商户看到/批了 B 商户的单据（**越权 + 数据泄露**） | 单据带 `tenantId`；收件箱查询与 `respond` **强制校验**（§3.14(d)） |
| 25 | **审核人未配置时静默卡死** | 单据永远 pending，没人收到通知，发起人干等 | 解析链（角色→部门→租户→管理员）全空 ⇒ **fail-closed 拒绝 + 高优提示管理员**（§3.14(c)） |
| 26 | **把「资产能不能用」当「要不要审」** | 有授权的连接器被误认为免审；或反过来把 rbac 授权塞进审批表 | 三态分清：**安装 ≠ 可用 ≠ 每次可用**；本文只管第三态（§1.6.1、`plugin.zh.md` L-7） |

---

## 六、待决问题（需产品 / 架构拍板）

1. **一期是否包含「模型回复文本审核」**？（需要新接缝，成本高；建议不含）
2. **业务审核策略的本地模式真源**：与系统权限同文件还是分文件？（本文建议**分文件**，理由 §3.2）
3. **「总是允许」的默认时限**：永久 / 90 天 / 会话？（涉及合规，建议默认**不提供永久**）
4. **收件箱批量通过的风险边界**：哪些风险级别**禁止**批量？（建议 `high` 禁止）
5. **转交 / 加签是否需要多人会签**（全部通过才放行）还是**任一通过**？
6. **审核超时时长 120s → 业务单据是否统一提到策略配置**？（本文建议：系统提权保持短超时，业务单据走策略 `timeoutMinutes`）
7. **IM / OA 回答器的优先级**：本机在线时是否**短路**远端（避免本地已批、远端又弹）？
8. **轨 1 / 轨 2 的产品边界**：哪些业务类型走同步（轨 1）、哪些走单据（轨 2）？**建议按「预计处理时长」分流**：< 2min 走轨 1；≥ 2min、需转交/加签一律轨 2。
9. **轨 2 的续跑是否允许自动**？（本文建议：默认**注入消息让模型决定**，不自动重放 —— 见风险 #18）
10. **并发 ask 的上限**：同一 step 最多允许几个 pending？超限是否降级为「自动拒绝多余项」以保护用户体验？
11. **子 agent 是否需要业务审核**？若需要 → 走「父级闸门」还是「子 agent 单据化」？（§1.5 限制 D / B12）
12. **是否引入模型预审**（借鉴 Auto review 的 reviewer）作为 L4 判定的增强？还是先只做规则引擎？（§3.12 / B14）
13. **Auto review 与业务审核是否同时开启**？两者在 pre-execute 上合流，需确认不会双弹（§3.12 + 风险 #1/#17）。
14. **单据落哪**（§3.13(b)）：本地 sqlite 权威 / 管控面 / 双写？SaaS 下单据含业务摘要上云是否需合规单独评估？
15. **跨天审批的默认超时**：24h / 72h / 不限？（本文建议至少 **24h**，并配多级升级）
16. **续跑消息由谁发**：系统消息（不可见）还是用户气泡（可见、可编辑）？**建议可见** —— 用户要知道「系统替我续了一次」。
17. **策略分层叠加的覆盖规则**：本文建议**更严者胜**（§3.14(b)），与 `rbac` 的「用户级可放宽」**方向相反** —— 需确认产品接受这个不对称。
18. **审核人解析的兜底**：无人可批时是 **fail-closed 拒绝**（本文建议）还是「降级为发起人自审」？（后者合规风险大）
19. **资产类审核（O2）的产品形态**：技能/提示词包的「生效前审批」走管理面，还是也要能在对话页发起？（本文建议管理面，§1.6.2）
20. **单据 schema 版本策略**：升级时旧单据如何处理？（前向兼容读 / 强制过期 / 迁移脚本）

---

## 附录 A：vendor 关键源码坐标

| 主题 | 文件 | 行 |
|---|---|---|
| `PreToolDecision`（allow/deny/cancel/ask） | `packages/core/tools/src/index.ts` | 607–611 |
| `pre-execute` 瀑布 + `serviceAsk` 调用 | 同上 | 1503–1538 |
| `serviceAsk`：approval 映射 | 同上 | 1727–1768 |
| `post-execute` 瀑布（`block` / `accept+content`） | 同上 | 1781–1820 |
| `ApprovalService`：request / decide / policy | `packages/interaction/user-approval/src/index.ts` | 215–307 |
| `ApprovalOutcome` / 事件契约 | `packages/interaction/user-approval/src/types.ts` | 28–93 |
| 审批子系统文档 | `docs/subsystems/approval.md` | 全文 |
| Web 回答器（输入框接管） | `packages/client/ui-approval/src/client/ApprovalPanel.tsx` | 全文 |
| Web 回答器契约（PendingApproval） | `packages/client/ui-approval/src/client/contract/slots.ts` | 74–176 |
| ACP 机器回答器 | `packages/acp/acp/src/index.ts` | 155–178 |
| pending 发布机制 | `packages/client/ui-session/src/client/index.ts` | 106–140, 391–410 |
| ⛔ **审批必须回合内**（硬校验 + 设计理由） | `packages/interaction/user-approval/src/index.ts` | 215–232 |
| `hasOpenTurn()` 判据（turn/start ↔ turn/end） | 同上 | 78–91 |
| `never` 策略在瀑布**之前**生效 | 同上 + `docs/subsystems/approval.md`「Dispatch and audit」 | — |
| **`PreStepDecision`（reject / enter）** | `packages/core/agent/src/runtime-types.ts` | 112–119 |
| `agent/pre-step` 调用点（每 step 前） | `packages/core/agent-loop/src/agent.ts` | 270–288 |
| **`PostToolDecision` 无 `ask`**（只有 accept/block） | `packages/core/tools/src/index.ts` | 613–619 |
| **`executionMode` / 并行组**（`isConcurrencySafe`） | 同上 | 1303–1313 |
| 并行调度语义（parallel scheduler 注释） | 同上 | 275–278, 355–359, 815 |
| `ApprovalRequest` 字段（含 `callId`、`signal` 撤单） | `packages/interaction/user-approval/src/index.ts` | 60–76（文档）；types.ts 同款 |
| `setPolicy` 投 `user-approval` 消息（策略变更对模型可见） | `docs/subsystems/approval.md`「Per-session policy」 | — |
| ⛔ **子 agent 审批钉死 `never`**（决策全文） | `.agents/notes/implemented/feature/2026-08-10-subagent-approval-pinned-never.md` | 全文 |
| 子 agent 委派权限捕获 `captureDelegatedPolicyOverrides` | `dsh-subagent/src/child-agent.ts`（引用） | — |
| 子 agent 权限/审批/深度总述 | `docs/subsystems/subagent.zh.md`「In-process backends: permission, depth, and seed」 | 455–463 |
| ➕ **Auto review（模型即审核员）** 决策全文 | `.agents/notes/implemented/feature/2026-08-28-auto-review.zh.md` | 全文 |
| ➕ Auto review 拒绝后转人工（复用 `ask`） | `.agents/notes/implemented/feature/2026-09-24-auto-review-user-approval-fallback.zh.md` | 全文 |
| ➕ Auto review 包（默认关闭，Web 可开） | `packages/experimental/auto-review/`（`README.zh.md` L46/L58/L62/L83） | — |

> **坐标核对说明**：以上坐标均在 **vendor/deepseek-harness v0.1.7-rc.2** 上**直接读取源码确认**（实读，非转述）；本表上半部分（`tools/src/index.ts` L607–611 / L1503–1538 / L1727–1768 等）**逐条核对一致**。

## 附录 B：DASEP 现有实现坐标

| 主题 | 文件 |
|---|---|
| 系统权限闸门（产 `ask`） | `dasep-plugins/asset-authorization/dasep-skill-guard/src/sections/guards.ts` |
| 进程内 pending / 回合授权 / 策略询问登记 | `dasep-common/src/types/approval-store.ts` |
| DSH 进程 answerer | `dasep-desktop/host/dasep-approval.ts` |
| RPC 端点（pending / respond） | `dasep-desktop/host/dasep-tools.ts` + `dasep-desktop/src/services/client.ts` |
| 输入框上方授权条 | `dasep-desktop/src/components/chat/PermissionAskBar.tsx` |
| 工具卡片内嵌审批 | `dasep-desktop/src/components/chat/turn/ToolCard.tsx`（L263–278） |
| pending 轮询 hook | `dasep-desktop/src/store/approvalPendings.ts` |
| 审核中心页（待接真数据） | `dasep-desktop/src/components/ApprovalCenter.tsx` |
| 审核中心插件（占位） | `dasep-plugins/execution-collaboration/dasep-approval/` |
| 工具调用投影（phase: running） | `dasep-desktop/src/components/chat/projection/chatProjection.ts` |
| HITL 策略模型 | `docs/dasep/plugin.zh.md` §1.8 |
| `dasep-approval` 审核中心插件规格（11 条功能清单） | `docs/dasep/plugin.zh.md` §2.6 第 22 项 |
| **主体层级（租户 → 部门 → 用户）+ `AssetRef`** | `docs/dasep/plugin.zh.md` §8（`dasep-rbac`） |
| **授权 ≠ 审核**（L-7 铁律） | `docs/dasep/plugin.zh.md` L-7 / §8 边界（「不做审批流」） |
| **资产三态：安装 ≠ 可用 ≠ 每次可用** | `docs/dasep/plugin.zh.md` §11（`dasep-asset-market`）/ §820 行 |
| **安装前「声明权限 vs 实际行为」校验** | `docs/dasep/plugin.zh.md` §2.6（`dasep-asset-market` 功能清单） |
| 六类资产（skill / prompt / connector / agent-pack / kb / model-key）注册 | `docs/dasep/plugin.zh.md` §2.6（`dasep-asset-hub` / `dasep-asset-core`） |
| 多 Profile（单机多用户隔离） | `docs/dasep/plugin.zh.md` §7（`dasep-instance` 功能清单 ⑦） |
| 本地 / SaaS 数据所有权（A 类权威源） | `docs/dasep/plugin.zh.md` §1.2 |
| **本方案与之的分工（别混三套）** | 系统权限 → `permission-model.zh.md`；资产授权 → `dasep-rbac`；业务审核 → **本文 + `dasep-approval`** |
| 五源合流铁律 | `docs/dasep/permission-model.zh.md` §7.2 |
| 审批挂卡片（P1-C） | `docs/dasep/model-output-presentation-gap.zh.md` §P1-C |
| 本方案补充记录（已合并进本文） | 键约束落 `dasep-desktop/.workbuddy/memory/MEMORY.md`「vendor DSH 审批（approval）硬约束」 |
