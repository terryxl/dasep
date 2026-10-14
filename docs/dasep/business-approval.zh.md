# DASEP 业务审核与人工介入（HITL）方案：调研 × 设计 × 落地

> **状态**：调研完成（2026-10-14）。本文是**结论文档 + 设计方案**，不含代码改动。
>
> **范围界定（重要）**：本文**不讨论**「本地访问目录 / 读写文件 / 执行命令」的授权 —— 那是**系统权限**（三档档位 + 沙箱围栏），归 [`permission-model.zh.md`](./permission-model.zh.md)。本文专讲**业务审核**：模型回复涉及业务合规需要人批、调用某个业务工具（连接器 / 内部工具 / 云端 RCP）需要人批、业务数据导出需要人批，以及**人批过程中的暂停、展示、恢复**。
>
> **对应架构**：[`plugin.zh.md`](./plugin.zh.md) §1.8（HITL 四层粒度 × 五动作）、§2.6 第 22 项（`dasep-approval` 审核中心）、§7（业务权限合流）。
>
> **相关文档**：[`permission-model.zh.md`](./permission-model.zh.md) §7（五源合流）、[`model-output-presentation-gap.zh.md`](./model-output-presentation-gap.zh.md)（过程展示与 P1-C 审批挂卡片）、[`tools-api.zh.md`](./tools-api.zh.md)、[`dsh-chat-resilience.zh.md`](./dsh-chat-resilience.zh.md)。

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
| RPC 通道 | `host/dasep-tools.ts` + `src/dsh/client.ts` | ✅ `dasep/approval/pending` / `dasep/approval/respond` |
| 对话页 UI | `src/components/chat/PermissionAskBar.tsx` | ✅ 输入框**上方**兜底弹条（轮询 800ms），按 scope 渲染「本回合允许 / 仅本次允许 / 禁止操作」+ 说明行 |
| 工具卡片内嵌 | `src/components/chat/turn/ToolCard.tsx` L263–278 + `src/data/approvalPendings.ts` | ✅ 同工具名匹配到 pending 时，卡片内渲染「允许 / 拒绝」（P1-C 已落地） |
| 审核中心插件 | `dasep-plugins/execution-collaboration/dasep-approval/` | ⬜ **占位**：只有 `cordis.yml`（配置项齐全）+ `ws-inbound.ts`（云端下行消息 → UI 上抛，业务处理待填充） |
| 审核中心页面 | `src/components/ApprovalCenter.tsx` | ⬜ **纯本地演示**（`data/home.ts` 的假数据 + `useState`），无后端 |
| 业务策略引擎（四层规则） | — | ⬜ **完全未做** |

**结论：管道通了，业务侧是空的。** 今天能跑的只有**系统权限**（skill-guard 的矩阵闸门）。本文要设计的是把 `plugin.zh.md` §1.8 的**业务审核策略**接到**同一条已经通了的管道**上。

### 1.5 两个必须知道的结构性限制（否则方案会跑偏）

**限制 A：`ask` 只能发生在「工具调用」这一刻。**

vendor 的审批缝只有 `tools/pre-execute` 一个入口。所以：

- ✅ 「调用订单系统导出 API 需要审核」—— 天然支持（它是个工具调用）。
- ❌ 「模型回复里出现了未经审核的客户名单」—— **没有 hook**。vendor 没有「模型输出审校」这个接缝。
- ❌ 「模型生成了需要审核的回复」—— 同上。

**模型的回复不是工具调用，`pre-execute` 拦不到它。** 想审「模型的回复内容」，有三条可行路线（详见 §3.4）：

1. **把「返回数据给模型」也做成工具调用**（连接器的查询/导出本来就是工具）→ 用 `pre-execute` 拦，这是**主推路线**；
2. `tools/post-execute` 瀑布（有 `block` 决策）→ 可以**事后拦工具结果**（在结果进上下文前把它变成 `isError`）—— 这是「结果侧审核」的现成接缝（见 §3.4）；
3. `dasep-guardrail` 的合规词表 + 双向脱敏（`plugin.zh.md` §2.6 第 18 项）→ 审**模型输出文本**，但它属于护栏层、不是审批层；真要「人批模型回复」需要新增一个**回合末审核点**（本方案给出设计，但标注为**扩展项**）。

> ⚠️ **特别注意**：vendor 的 `tools/pre-execute` 里 `PreToolDecision` 的注释明写 *"Input rewriting is excluded because arguments are already logged and presented"* —— **审批不能改写工具参数**。想做「redact 脱敏」得在**工具结果侧**（`post-execute` 或工具自身）做，不能在 pre-execute 改参数。

**限制 B：授权是「一次性」的。**

`allowed-once` 是唯一授权值。这意味着**「以后这类操作都别再问我」必须由我们自己实现**。

- 我们**已经**实现了「回合级」记忆（`approval-store.ts` 的 `turns` 表 + `hasTurnGrant`）—— 授权一次，**本回合内同格**不再问。
- **跨回合 / 永久授权**没做（`permission-model.zh.md` §0 的 **P4** 标为「⬜ 未做」，且注明「目录类不可实现」）。业务审核的「总是允许该连接器的导出」显然是产品要的，**必须在策略层落一条持久规则**，而不是指望 approval 通道。设计见 §3.5。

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

    AN --> ASK
    GP["**新** dasep-business-gate<br/>四层策略引擎 → ask/deny/allow"] -.->|"登记 callId→单据"| POL
    GP -.-> Pre

    ASK --> RPC["dasep/approval/pending · respond<br/>(host/dasep-tools.ts)"]
    RPC --> UI1["对话页：输入框上方授权条<br/>PermissionAskBar"]
    RPC --> UI2["对话页：工具卡片内嵌审批<br/>ToolCard + useApprovalPendings"]
    RPC --> UI3["**新** 审核收件箱页<br/>ApprovalInbox（列表/详情/批量/转交）"]
    POL --> RPC

    UI1 --> RPC2["respond → settle"]
    UI2 --> RPC2
    UI3 --> RPC2
    RPC2 --> AN2["answerer 返回 outcome"]
    AN2 --> WF2["瀑布 settle"] --> SA2["allowed-once → 放行<br/>否则 → deny 结果"]
    SA2 --> Run
    SA2 --> Deny

    AN -.->|"audit 自动落"| AUD["approval/asked + approval/decided<br/>（仅日志，不进上下文）"]
```

**核心原则（沿用 `permission-model.zh.md` §7.2 铁律）**：**N 个决策源 → meet（最严者胜）→ 1 个决策 → 至多 1 次审批**。业务审核（`dasep-approval`）与系统权限（`skill-guard`）、沙箱提权（vendor `approveEscalation`）**共用同一条 approval 通道、同一个 answerer、同一套 UI** —— 绝不新开第二套审批。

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
| **工具返回的数据**要审核后才能进模型 | `post-execute` → `block` | ★ **现成接缝**：工具已跑完，把结果变 `isError` + 反馈，数据不进上下文。适合「查询类连接器返回敏感数据」 |
| 工具返回数据要**脱敏**后进模型 | `post-execute` → `accept` + 替换 `content` | `accept` 支持替换 `content`；`redact` 动作落这里 |
| **模型对用户的最终回复**要审核 | ⚠️ **无现成接缝** → 需自建「回合末审核点」 | vendor 没有「模型输出审校」hook。可行做法：**让这条回复也经过一个工具**（如 `submit_reply(text)`），或用 `agent/pre-step` / 回合 tail 拦截。**建议作为二期扩展，不要塞进一期** |
| 模型回复命中合规词表 | `dasep-guardrail`（护栏层，非审批层） | 词表 + 双向脱敏；无需人批的自动处理走这里 |

**建议的一期边界**：**A 层（pre-execute `ask`）+ B 层（post-execute `block`/redact）**。C 层（回合末审核模型回复）标记为二期，因为它需要 vendor 提供新接缝或我们自建——**不要在一期假装能做**。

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

### 3.8 审核收件箱（离开对话也能批）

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

---

## 四、落地清单（建议顺序）

| 序 | 做什么 | 关键点 | 规模 | 依赖 |
|---|---|---|---|---|
| **B0** | **`callId` 透传**：`host/dasep-approval.ts` 存 `req.callId`；`ApprovalAskView` 加 `callId?`；前端 `ToolCard` / `useApprovalPendings` 改**按 callId 精确匹配**（toolName 兜底） | 小 | 小 | — |
| **B1** | **业务审核策略引擎**：新增 `dasep-common/src/business-approval/`（四层匹配 + 五动作判定，纯函数）；策略真源：本地模式用 `config/business-approval-policy.json`，云端模式走 `control-plane` #10 域 | 中 | 中 | — |
| **B2** | **合流点**：`tools/pre-execute` 上把「系统权限矩阵」与「业务审核策略」**meet 合并**成单决策；多 `ask` 去重成一条理由 | ★ 关键，别让两家各自 ask | 中 | B1 |
| **B3** | **审核单扩展**：`approval-store.ts` 的 `ApprovalAskView` → 增加 §3.3 字段；`askForApproval` 支持 `task` 载荷；`registerPolicyAsk` 扩展为「登记整张单据」 | 中 | 中 | B0 |
| **B4** | **对话页三处展示**：① `ToolCard` 内联审批（升级为完整审核单渲染）② `PermissionAskBar` 保留兜底 ③ **新增回合级「已暂停」提示行** | 中 | 中 | B3 |
| **B5** | **审核收件箱**：`ApprovalCenter.tsx` 接真数据（列表 / 详情 / 批量 / 转交 / 加签 / 倒计时） | 大 | 大 | B3 |
| **B6** | **`post-execute` 结果侧审核**：`redact` / `limit` / 「数据敏感需审」落到 `block` / `accept+content` | 中 | 中 | B1 |
| **B7** | **授权粒度扩展**：「本会话内同类」+「总是允许（持久规则）」；设置页可查看/撤销 | 中 | 中 | B1 |
| **B8** | **审计对齐**：复用 vendor 免费送的 `approval/asked` + `approval/decided`；额外把 `source` + `revision` + 单据摘要送 `dasep-audit` | 小 | 小 | B3 |
| **B9** | **注册式回答器**：IM（`dasep-channel`）/ 外部 OA（`dasep-connector-oa`）各自注册；改 `dasep-approval` 为 `next()` 链 | 中 | 中 | B5 |
| **B10**（二期） | **回合末审核模型回复**（C 层）：需自建接缝，风险高 | 大 | 大 | — |
| **B11**（健壮性） | **重启孤儿审批**：启动扫描 `asked` 无 `decided` 的会话，补提示 | 小 | 小 | — |

**最小可用路径**：**B0 → B1 → B2 → B3 → B4**（就能实现「第三个工具需审核并暂停 → 通过后继续」的完整体验）。收件箱（B5）可以并行。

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

---

## 六、待决问题（需产品 / 架构拍板）

1. **一期是否包含「模型回复文本审核」**？（需要新接缝，成本高；建议不含）
2. **业务审核策略的本地模式真源**：与系统权限同文件还是分文件？（本文建议**分文件**，理由 §3.2）
3. **「总是允许」的默认时限**：永久 / 90 天 / 会话？（涉及合规，建议默认**不提供永久**）
4. **收件箱批量通过的风险边界**：哪些风险级别**禁止**批量？（建议 `high` 禁止）
5. **转交 / 加签是否需要多人会签**（全部通过才放行）还是**任一通过**？
6. **审核超时时长 120s → 业务单据是否统一提到策略配置**？（本文建议：系统提权保持短超时，业务单据走策略 `timeoutMinutes`）
7. **IM / OA 回答器的优先级**：本机在线时是否**短路**远端（避免本地已批、远端又弹）？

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

## 附录 B：DASEP 现有实现坐标

| 主题 | 文件 |
|---|---|
| 系统权限闸门（产 `ask`） | `dasep-plugins/asset-authorization/dasep-skill-guard/src/sections/guards.ts` |
| 进程内 pending / 回合授权 / 策略询问登记 | `dasep-common/src/types/approval-store.ts` |
| DSH 进程 answerer | `dasep-desktop/host/dasep-approval.ts` |
| RPC 端点（pending / respond） | `dasep-desktop/host/dasep-tools.ts` + `dasep-desktop/src/dsh/client.ts` |
| 输入框上方授权条 | `dasep-desktop/src/components/chat/PermissionAskBar.tsx` |
| 工具卡片内嵌审批 | `dasep-desktop/src/components/chat/turn/ToolCard.tsx`（L263–278） |
| pending 轮询 hook | `dasep-desktop/src/data/approvalPendings.ts` |
| 审核中心页（待接真数据） | `dasep-desktop/src/components/ApprovalCenter.tsx` |
| 审核中心插件（占位） | `dasep-plugins/execution-collaboration/dasep-approval/` |
| 工具调用投影（phase: running） | `dasep-desktop/src/components/chat/projection/chatProjection.ts` |
| HITL 策略模型 | `docs/dasep/plugin.zh.md` §1.8 |
| 五源合流铁律 | `docs/dasep/permission-model.zh.md` §7.2 |
| 审批挂卡片（P1-C） | `docs/dasep/model-output-presentation-gap.zh.md` §P1-C |
