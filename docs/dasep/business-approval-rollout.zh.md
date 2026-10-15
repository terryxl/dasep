# DASEP 业务审核落地施工单（v3 · 只做云的「两侧」：出站前置 与 入站后置）

> **本篇定位**：[`business-approval.zh.md`](./business-approval.zh.md) 是**机制与设计依据**（vendor 接缝、轨 1/轨 2、四类对象、策略模型）；
> [`business-approval-layout.zh.md`](./business-approval-layout.zh.md) 是**落点分工**（谁放哪个插件/包/进程）。
> 本篇是**施工顺序**，只回答一件事：**这一期到底要做哪些能力、砍掉哪些、怎么分别验收。**

---

## 〇、v3 的改动（相对 v2：删掉"因为还没云"而写的东西）

> 口径来源（用户原话）：**「核心是本地要做到：发送审核到云端之前所有的能力；与收到审批结果（通过、拒审等）的后记操作能力。就这两个。至于哪些需要审核，通过本地测试 mock 数据。」**

| # | v2 里有什么 | v3 怎么处理 | 为什么 |
|---|---|---|---|
| 1 | `TicketDecisionSource` 抽象接口（P2-1） | ❌ **删除** | 只有一个实现（本地），**抽象为零收益**。接云时加的是"调用方"，不是"实现类" |
| 2 | 上行/下行 envelope 预留 + mock channel（P2-2） | ❌ **删除** | **没有任何调用方**。写了只有自己用，就是"没用的代码" |
| 3 | 单据流转审计独立条目（P2-3） | ❌ **删除** | vendor 已免费留痕（`approval/asked\|decided`）；本轮无合规要求 |
| 4 | 策略引擎（四层×五动作）排在 P1-1 | ⬇️ **降为 P2** | A 段要的是**判定接口**，不是**策略引擎**。"哪些要审"本期一张名单够（见 §二） |
| 5 | — | ➕ **新增本版灵魂判据** | 见 §二：**「谁调用它？」** |

**一句话**：v2 花了不少篇幅铺"接云的地基"，而用户要的是"**云的两侧**"。这一段（上行→云裁决→下行）**一行代码都不写**。

---

## 一、边界：切开两段，中间不写

<svg viewBox="0 0 680 386" width="100%" role="img" xmlns="http://www.w3.org/2000/svg">
<title>业务审核的三段边界：出站前置与入站后置本地全做，中间云往返不写</title>
<desc>A 段出站前置（识别、判定、建单落盘、挂起、就绪）与 C 段入站后置（结果归一、状态与消费、恢复执行、驳回终止、界面反馈）本地实现；B 段云往返本期不写实现。</desc>
<defs>
<marker id="baArrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
<path d="M2 1L8 5L2 9" fill="none" stroke="context-stroke" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
</marker>
</defs>
<rect x="40" y="40" width="600" height="104" rx="14" fill="#E1F5EE" stroke="#0F6E56" stroke-width="0.5"/>
<text x="60" y="62" font-family="sans-serif" font-size="14" font-weight="500" fill="#085041" dominant-baseline="central">A 段 · 出站前置（本地全做，生产标准）</text>
<rect x="60" y="76" width="106" height="34" rx="6" fill="#9FE1CB"/>
<text x="113" y="93" font-family="sans-serif" font-size="12" fill="#04342C" text-anchor="middle" dominant-baseline="central">① 识别</text>
<rect x="172" y="76" width="106" height="34" rx="6" fill="#9FE1CB"/>
<text x="225" y="93" font-family="sans-serif" font-size="12" fill="#04342C" text-anchor="middle" dominant-baseline="central">② 判定</text>
<rect x="284" y="76" width="106" height="34" rx="6" fill="#9FE1CB"/>
<text x="337" y="93" font-family="sans-serif" font-size="12" fill="#04342C" text-anchor="middle" dominant-baseline="central">③ 建单落盘</text>
<rect x="396" y="76" width="106" height="34" rx="6" fill="#9FE1CB"/>
<text x="449" y="93" font-family="sans-serif" font-size="12" fill="#04342C" text-anchor="middle" dominant-baseline="central">④ 挂起</text>
<rect x="508" y="76" width="106" height="34" rx="6" fill="#9FE1CB"/>
<text x="561" y="93" font-family="sans-serif" font-size="12" fill="#04342C" text-anchor="middle" dominant-baseline="central">⑤ 就绪</text>
<text x="60" y="128" font-family="sans-serif" font-size="12" fill="#0F6E56" dominant-baseline="central">② 的判据 = 一张本地名单（mock 数据），不是策略引擎</text>
<line x1="340" y1="144" x2="340" y2="168" stroke="#888780" stroke-width="1.5" marker-end="url(#baArrow)"/>
<rect x="140" y="172" width="400" height="62" rx="14" fill="#F1EFE8" stroke="#888780" stroke-width="0.5" stroke-dasharray="4 3"/>
<text x="340" y="194" font-family="sans-serif" font-size="14" font-weight="500" fill="#444441" text-anchor="middle" dominant-baseline="central">B 段 · 云往返（上行 → 裁决 → 下行）</text>
<text x="340" y="214" font-family="sans-serif" font-size="12" fill="#5F5E5A" text-anchor="middle" dominant-baseline="central">本期一行不写 · 只留两个接缝</text>
<line x1="340" y1="234" x2="340" y2="258" stroke="#888780" stroke-width="1.5" marker-end="url(#baArrow)"/>
<rect x="40" y="262" width="600" height="104" rx="14" fill="#E1F5EE" stroke="#0F6E56" stroke-width="0.5"/>
<text x="60" y="284" font-family="sans-serif" font-size="14" font-weight="500" fill="#085041" dominant-baseline="central">C 段 · 入站后置（本地全做，生产标准）</text>
<rect x="60" y="298" width="106" height="34" rx="6" fill="#9FE1CB"/>
<text x="113" y="315" font-family="sans-serif" font-size="12" fill="#04342C" text-anchor="middle" dominant-baseline="central">① 结果归一</text>
<rect x="172" y="298" width="106" height="34" rx="6" fill="#9FE1CB"/>
<text x="225" y="315" font-family="sans-serif" font-size="12" fill="#04342C" text-anchor="middle" dominant-baseline="central">② 状态与消费</text>
<rect x="284" y="298" width="106" height="34" rx="6" fill="#9FE1CB"/>
<text x="337" y="315" font-family="sans-serif" font-size="12" fill="#04342C" text-anchor="middle" dominant-baseline="central">③ 恢复执行</text>
<rect x="396" y="298" width="106" height="34" rx="6" fill="#9FE1CB"/>
<text x="449" y="315" font-family="sans-serif" font-size="12" fill="#04342C" text-anchor="middle" dominant-baseline="central">④ 驳回终止</text>
<rect x="508" y="298" width="106" height="34" rx="6" fill="#9FE1CB"/>
<text x="561" y="315" font-family="sans-serif" font-size="12" fill="#04342C" text-anchor="middle" dominant-baseline="central">⑤ 界面反馈</text>
<text x="60" y="350" font-family="sans-serif" font-size="12" fill="#0F6E56" dominant-baseline="central">③ = resume 会话 + 注入消息 → 模型重发 → 闸门短路放行 ｜ 跨天：启动对账 + 惰性过期</text>
</svg>

> 上面这张是**一图概览**（三段边界）；下方结构图是它的**逐条编号展开**（A1a/A2/C3d …），细节以 §四 / §六 的能力表为准。

```
模型决定调用某工具（工具 / 技能 / 连接器操作 —— 三类同源，见 §三）
        │
   ┌────▼─────────────────────【A 段 · 出站前置】─────────────────────┐
   │  本地全做 · 生产标准 · 独立可验收                                  │
   │                                                                  │
   │  A1 识别  闸门拦截 + 三类归一 + facts 抽取（name/args/session/call）│
   │  A2 判定  这次要不要人批   ← ★ 名单（mock 数据），不是策略引擎      │
   │  A3 建单  单据全字段 + 单号 + 幂等键 + 超时 + **落盘**             │
   │  A4 挂起  回合**正常结束** + deny reason（让模型"停"）+ 会话内锚点  │
   │  A5 就绪  单据进入 pending，**字段自洽、可序列化、可被取走**         │
   └──────────────────────────────┬───────────────────────────────────┘
                                  │  ★ 到这里，A 段的事就做完了
                     ┌────────────▼────────────┐
                     │   【B · 云往返】          │   ← ★★ 本期边界
                     │   上行 → 云端裁决 → 下行  │      不写实现（§五）
                     └────────────┬────────────┘
                                  │  ★ 结果从这里进来（本地期由"本地裁决入口"喂）
   ┌──────────────────────────────▼───────────────────────────────────┐
   │  C1 归一  结果 → 本地终态（通过 / 驳回 / 过期 / 取消）             │
   │  C2 流转  状态机 + **一次性消费**（consumed_at）+ 幂等去重          │
   │  C3 通过  resume 会话 → **注入一条消息** → 模型重发 → 闸门短路放行 │
   │  C4 驳回  注入驳回原因 → 模型换策略或停                            │
   │  C5 反馈  卡片状态刷新 + 侧栏计数 + 会话内提示行                    │
   │  C6 跨天  启动对账 + 惰性过期（重启后 A/C 两段仍成立）             │
   └──────────────────────────────────────────────────────────────────┘
     【C 段 · 入站后置】本地全做 · 生产标准 · 独立可验收
```

### ★ 切成两段最大的好处：**验收也切成两段**（这是"云未接也能全部验证"的原因）

| | A 段验收 | C 段验收 |
|---|---|---|
| 输入 | 一次受控的工具/技能调用 | **手工喂一个结果**（改 SQL 或调本地裁决入口） |
| 期望 | 单据落盘、字段齐全、回合干净结束、无 pending 泄漏 | 恢复/驳回链路全跑通、一次性、状态与界面同步 |
| 需要云端吗 | ❌ 不需要 | ❌ 不需要 |
| 需要重新造单据吗 | — | ❌ 用 A 段落的那张单 |

⇒ **两段解耦 ⇒ 可并行开发、分别回归。** 中间那段是唯一"无法验证"的部分，而它恰好是唯一"不属于本地能力"的部分。

**跨天不是第三段**，是 A/C 两段共同的验收维度：A 段跨天 = 重启后单据还在；C 段跨天 = 重启后喂结果仍能恢复。

---

## 二、★ 本版灵魂判据：「谁调用它？」

> 用户说"不要因为还没云端写没用的代码"。但"什么算没用"需要一个**可执行的判据**，否则每块代码都能自称"为将来预留"。

**判据：写这块代码之前，先指认它的调用方。指不出来，就不写。**

| 代码 | 调用方是谁 | 结论 |
|---|---|---|
| **判定接口**（`shouldRequireApproval(subject)`） | ★ **闸门（A1 之后那一步）现在就调** | ✅ **必须写** —— 不写 A 段断链 |
| **裁决入口函数**（`applyDecision({ticketId, decision, approver, comment, source})`） | ★ **本地裁决入口现在就调**（§五） | ✅ **必须写** —— 不写 C 段断链 |
| 单据表 | A3 写 / C2 读 / 启动对账读 | ✅ 必须写 |
| **策略引擎**（四层匹配 × 五动作） | ❌ 现在**没人调**（名单就够） | ❌ **不写**（P2） |
| **`TicketDecisionSource` 抽象** | ❌ 只有一个实现 | ❌ **不写** |
| **上行 envelope / mock channel** | ❌ 没有发送方 | ❌ **不写** |
| 收件箱页面 | ❌ 复用现有授权条即可 | ❌ **不写** |

### 「抽象接口」和「明确入口」的区别（这条最容易被误判）

- **抽象接口** = 为**不存在的第二个实现**预留 ⇒ 现在写 = 白写。**接云时加的是调用方，不是实现类** —— 云端下行处理器调的是**同一个** `applyDecision`。
- **明确入口** = 为**已经确定的唯一入口**收口 ⇒ 现在写 = 不写就返工。它的价值不在多态，在**幂等 + 唯一**（防止两个来源各写一套状态）。

⇒ 所以 §五 的 `applyDecision` **不是"云接口"**，它是 **C 段的入口函数**；"能被云调用"只是它的**附带性质**，不是它的存在理由。

---

## 三、A 段第 ① 步：三类被审对象，一个闸门（实测结论，别再分头造接缝）

用户举的三个例子（工具 / 技能 / 连接器操作）在 DSH 里**全部是「工具调用」**：

| 用户在说什么 | 在 DSH 里的形态（实测） | 单据 `subjectKind` |
|---|---|---|
| 「大模型调用了一个 tool」 | 内建工具 `read_file` / `pwsh` / `web_fetch` … | `'tool'` |
| 「大模型使用了一个技能」 | ★ **技能本身就是工具**：`vendor/.../skill/tool-skill/src/index.ts` L82 `name: 'skill'`、L161 `ctx.tools.register(skillTool)`；技能名在 `args.name` | `'skill'` |
| 「员工连接器操作（用友等）」 | 连接器工具由 `dasep-connector-core/src/tool-bridge.ts` L137 `registerConnectorTools` 注册，**也是工具** | `'connector'` |

⇒ **不需要为三类分别造接缝**，差异只体现在单据的 `subjectKind` 上。

> ⚠️ 技能审核有两种语义，**必须选一种**：
> **(a) 门槛式** —— `skill` 工具被调用即审（拦"要不要让模型用这个技能"）。实现最简，**P0 就做这个**。
> **(b) 代理式** —— 技能激活后它用的所有工具都审。需要「技能-工具」归属映射（**现在没有**）⇒ 后置。
>
> ⚠️ 注意 `skill` 工具本身**不执行业务动作**，它只是"加载技能说明书"。所以 **(a) 的语义是"准不准用这个技能"，不是"这个技能要做的操作有没有害"** —— 这个话术要跟产品对齐，否则演示时会被问住。

### 三条硬事实（决定"为什么必须落盘 + 挂起"，A3/A4 的全部理由）

| # | 事实 | 证据 | 后果 |
|---|---|---|---|
| **F1** | `tools/pre-execute` 决策词表**只有 4 个值**：`allow` / `deny` / `cancel` / `ask`，**没有 defer / hold / suspend** | `vendor/.../core/tools/lib/types/index.d.ts` L445–460 | **不能"挂在闸门上等一天"** |
| **F2** | `ask` 的实现是**内存 Promise + 120s 超时** | `dasep-common/src/types/approval-store.ts` L221–229、L87 | 进程重启 ⇒ pending 蒸发、回合消失、这次调用永久丢失 |
| **F3** | answerer 返回词表由 vendor 定死：`allowed-once` / `rejected` / `cancelled` / `unavailable`，非词表值归一成 `unavailable` | `vendor/.../interaction/user-approval/src/index.ts` L55、L288 | **状态不能靠返回值传**，只能自己落表 |

> ★ 所以 A 段挂起的形态只能是 **`deny` + 落盘**（不是"更长的 ask"），C 段恢复只能是 **resume 会话 + 注入消息 + 模型重发**（不是"回合从断点续跑"——DSH 的 resume 恢复的是**会话历史**，不是被打断的回合）。

---

## 四、A 段 · 出站前置能力清单（本地全做）

**这一段的终点是"单据已就绪、可以出门"** —— 出门之后的事不归它管。

| 编号 | 能力 | 具体做什么 | 落点 | 现状 |
|---|---|---|---|---|
| **A1a** | **闸门接缝** | 订阅 `tools/pre-execute`，抽 facts（`name` / `args` / `sessionId` / `callId`） | `dasep-plugins/asset-authorization/dasep-skill-guard/src/sections/guards.ts`（逻辑）+ `dasep-desktop/host/dasep-skill-guard.ts`（薄壳）· **DSH** | ✅ 接缝已在（当前临时放行） |
| **A1b** | **单决策合流** | 循环护栏 / 系统权限矩阵 / **业务审核**三条判定**必须合流为一次决策** | 同上（`applyVerdict()` 已是唯一出口） | ⚠️ 加业务分支时不许各自返回 ask（历史事故：`asked×2 / decided×1 / 回合永久挂起`） |
| **A1c** | **三类归一** | `subjectKind`（`tool`/`skill`/`connector`）+ `subjectName` + `subjectArgsSummary` | 同上 + `dasep-common` 的类型 | 🆕 |
| **A2** | **判定接口** | `shouldRequireApproval(subject) → pass \| approve`。**这是接口，不是一个引擎** | 接口在 `dasep-common`；一期实现读 **一张名单** | 🆕 |
| **A2-data** | **★ mock 数据（名单）** | `{ enabled, requireApproval: [{kind,name} \| {kind,namePrefix}], defaultTimeoutHours }` | ★ **本地文件**（DSH 可直接读，零跨进程）—— 见下方「策略真源」说明 | 🆕 |
| **A3a** | **单据模型** | 全字段（含 `idempotency_key` / `expires_at` 绝对时间戳 / `decision_source` / `approver_id` / `tenant_id`）—— 见 §六 | `dasep-common/src/types/`（类型） | 🆕 |
| **A3b** | **落盘** | 建单写表；同 `(session_id, idempotency_key)` 唯一索引防重复建单 | 待拍板（§七 P0-前置） | 🆕 |
| **A3c** | **人读单号** | `AP-YYYYMMDD-####`，落盘时生成 | 同上 | 🆕 |
| **A4a** | **挂起** | 返回 `deny`，`reason` 明确"该操作已提交人工审核（单号 AP-xxx），请结束本轮，审核通过后会通知你重试" | `guards.ts`（`applyVerdict` 出口） | 🆕 |
| **A4b** | **回合干净结束** | 不阻塞、不超时、不占内存；**不是报错、不是卡住** | 同上（返回 deny 即可，无需改 vendor） | 🆕 |
| **A4c** | **会话内锚点** | 会话里留一条「已提交审核 · 单号 X」提示行 / 卡片（**让用户知道发生了什么**） | `src/components/chat/turn/ExecutionBlock.tsx` + `ToolCard.tsx` | ✏️ 按钮已有，改渲染内容 |
| **A5** | **就绪态** | 单据处于 `pending`，字段自洽可序列化 ⇒ **这正是"上行 payload"，不需要另造一份** | — | 🆕 |

> **★ 契约来源（2026-10-15 补）**：A2-data 那张名单**不是自创格式** —— 它是
> [`unified-permission-rbac.zh.md`](./unified-permission-rbac.zh.md) **§6.4 `ApprovalPolicyDto` 的退化子集**：
> 一期只用到 `rules[].match.layer = 'L1' | 'L2'` 与 `rules[].action = 'approve' | 'pass'`，
> `params` / `verb` / `sensitiveFields`（L3/L4）留空即可。
> **字段名一律照 §6.4，别在这里另起一套**；接云时把"名单"换成云端下发的 `ApprovalPolicyDto`，**闸门代码不用改**。
> ⇒ mock 载荷的完整样例（资产授权 + 操作目录 + 审批策略三段，用友订单系统）见 **§6.7.2**。

### ★ 策略真源：为什么 v3 读本地文件（与 `plugin.zh.md` §1.8 的差异要讲明）

`plugin.zh.md` §1.8 说策略存**管控面元数据域**（`dasep-control-plane` 的 `approvalPolicy()`）。
但实测：**`dasep-control-plane` 在 dasep-host 进程，闸门在 DSH 进程** ⇒ 这是与 `dasep-rbac` **同源的跨进程断点**（见 layout §三）。

⇒ **v3 裁决**：一期策略**读本地文件**（DSH 直接可读，零跨进程），但**形状按 `approvalPolicy()` 的契约设计**。
将来 control-plane 下发时，改的是"**读哪里**"，不是闸门、不是引擎、不是单据字段。
**这不是绕开架构，而是把"跨进程取数"这个待拍板前置（§七）推到 P2。**

---

## 五、B 段 · 云边界：只有一个接缝

**本期不写任何云相关代码。** 中间这段靠两个"数据接缝"顶住：

### 接缝 1（上行方向）：**单据表本身就是上行 payload**

A 段落的那张表，字段已经包含云端裁决需要的一切（含 `tenant_id` / `approver_id` / `decision_source` 占位）。
⇒ 接云时，上行器**读这张表**即可，**不需要"序列化成另一个形状"**。这就是"字段先留"的全部意义。

### 接缝 2（下行方向）：**唯一的裁决入口函数**

```ts
// 形状示意（不是最终签名，实现时定）
applyDecision(ticketId, {
  decision: 'approved' | 'rejected',
  approver: { id, tenantId, displayName? },
  comment?: string,
  source: 'local' | 'cloud',        // ← 现在只填 'local'
  at: number,                        // 裁决时刻（epoch ms）
}): Promise<ApplyResult>
```

| 谁调它 | 什么时候 | 本期 |
|---|---|---|
| **本地裁决入口**（前端按钮 → RPC → 这里） | 现在 | ✅ **要写**（C 段的唯一入口） |
| 云端下行处理器 | 将来 | ❌ **不写**（接云时加**一行调用**，不加实现类） |

**必须的语义**（这是这个函数存在的真正理由）：
1. **幂等** —— 同一 `ticketId` 重复到达只生效一次（返回"已处理"，不重复恢复）；
2. **唯一** —— 所有结果来源都走它，防止"本地批了 + 云也批了"各写一套状态；
3. **不执行副作用** —— 它只改状态 + 触发 C 段，**恢复动作（resume/注入）由 C 段做**。

> ⇒ 一句话：**接缝不是接口，是一个收口函数。** 抽象需要 ≥2 个实现才有价值；收口只需要 1 个入口 + 明确的参数形状。

---

## 六、C 段 · 入站后置能力清单（本地全做）

**这一段的起点是"结果已经到手上"** —— 从哪来不归它管。

| 编号 | 能力 | 具体做什么 | 落点 | 现状 |
|---|---|---|---|---|
| **C1** | **结果归一** | 结果 → 本地终态：`approved` / `rejected` / `expired` / `cancelled`。★ **注意 `expired` 是本地能自己产生的终态**（跨天超时），不依赖云 | 裁决入口所在模块 · **DSH** | 🆕 |
| **C2a** | **状态机** | `pending → approved \| rejected \| expired \| cancelled`；每次流转写 `revision`（乐观锁） | 同上 | 🆕 |
| **C2b** | **一次性消费** | 短路命中后写 `consumed_at`；**同一单不能被消费第二次** | 同上 | 🆕 |
| **C2c** | **幂等去重** | 重复的结果到达 → 返回"已处理"，**不重复恢复、不重复注入** | 同上 | 🆕 |
| **C3a** | **恢复会话** | `approved` ⇒ `resume` 会话（DSH 有 `ctx.agents.resume`） | `dasep-desktop/host/dasep-approval-ticket.ts` · **DSH** | 🆕 |
| **C3b** | **注入消息** | 注入**一条**消息：单号 + 原调用的工具名/参数摘要 + "审核已通过，请重新执行" | 复用投递通道（见下方「待实测确认」） | 🆕 |
| **C3c** | **模型重发** | 模型在新回合里**自发**重发原调用 | — | ★ **不变量**：**绝不自动重放**（环境可能已变：数据被改、权限被收 ⇒ 静默重放 = 重复副作用） |
| **C3d** | **闸门短路放行** | 闸门第一步先查：`session_id + idempotency_key + decision='approved' + consumed_at IS NULL` ⇒ 命中则写 `consumed_at` 并 `allow` | `guards.ts`（A1a 的同一次订阅里，**在 A2 之前**） | 🆕 |
| **C4** | **驳回处理** | `rejected` ⇒ 注入驳回原因 ⇒ 模型换策略或停下（**不是"永久禁止"**：同一次调用不许重复建单去骚扰用户） | 同 C3a | 🆕 |
| **C5a** | **卡片状态刷新** | 会话内锚点从「待审」变「已通过 / 已驳回」 | `ExecutionBlock.tsx` / `ToolCard.tsx` | 🆕 |
| **C5b** | **本地裁决入口** | 复用**已有**的会话内授权条形态（`PermissionAskBar` 位置），承载单据字段 —— **不新写收件箱页面** | `src/components/chat/PermissionAskBar.tsx` | ✏️ 承载内容改造 |
| **C6a** | **启动对账** | 进程启动时扫非终态单据，标出孤儿（会话已删） | `dasep-approval-ticket.ts` 启动钩子 · **DSH** | 🆕 |
| **C6b** | **惰性过期** | **读时**判定 `now > expires_at`（内存定时器只做提前提醒）—— 靠定时器 ⇒ **休眠/重启/改时区后算错** | 同上 | 🆕 |

### ⚠️ 待实测确认的一处（不写"想当然"的注释）

**"从 Node 侧（DSH）往一个已存在会话注入一条消息"的具体 API 需要开工时实测。**
已知：前端侧有现成的 `session/prompt`（unary，`src/services/client.ts` L417、L752）；DSH 侧有 `ctx.agents.resume`。
**两条路要先验证一条能跑通，再动手写 C3** —— 这是 C 段唯一有技术不确定性的地方，**不要基于推测设计**。

⚠️ 另外：`src/services/rpc.ts` L93 有一句「`session/prompt` 重放会重复提问」—— **注入必须是"一次"，且要有幂等保护**（C2c），否则重试会重复触发模型。

---

## 七、三个必须先定死的前置（P0 开工前）

| # | 问题 | 选项 | 建议 |
|---|---|---|---|
| **P0-前置 1** | ★ **单据表物理落点** | **(i)** DSH 侧自持（用已开着的 `main.db`）；**优点**：C3d 短路放行零跨进程；**缺点**：越过 `dasep-store-sql`（架构 R6）<br>**(ii)** 归 `dasep-store-sql` 的 `approval_task`，两侧开**同一个**库文件（SQLite WAL 支持多进程）；**优点**：合规；**缺点**：A3b 建单变成跨进程写 | **(ii)** —— 但**先确认两侧库路径一致**；若不一致，退回 (i) 并记账。<br>★ **无论哪条，A/C 两段的逻辑与单据字段都不变** —— 这是落地位置问题，不是设计问题 |
| **P0-前置 2** | **rbac 跨进程取数** | (a) 公告板式共享（照 `host/cloud-link.ts`）；(b) DSH 只做粗拦 + 细判延后 | **(a)** —— 与 A2 的策略读法同构；二期统一 |
| **P0-前置 3** | **技能审核语义** | (a) 门槛式 / (b) 代理式 | **(a)** —— (b) 需要"技能-工具"映射，现在没有 |

---

## 八、优先级（只按 A / C 两段排）

```
P0  A 段全通 + C 段全通   ← 必须成对！只做 A = 单据能看不能办；只做 C = 没有单可喂
      ├ A1a A1b A1c  A2 A2-data  A3a A3b A3c  A4a A4b A4c  A5
      └ C1 C2a C2b C2c  C3a C3b C3c C3d  C4  C5a C5b
      跨天维度：C6a C6b

P1  体验与健壮     ── 完整审核单渲染 / pending 队列化（并发丢单真 bug）/ 提示行打磨
P2  「哪些要审」升级 ── 判定接口的实现从"名单"换成"策略引擎"（四层×五动作）；闸门调用点不动
P3  云与后置       ── 云端实际接入 / 多级审核人 / 资产维度 / 结果侧脱敏 / 子 agent / 模型预审 / 回复审核
```

### P0 的验收（**两段分开验，合起来验一次跨天**）

**A 段（不需要任何裁决）**
1. 让模型调用一个受控工具/技能 → 会话出现「已提交审核 · 单号 AP-…」；
2. **回合正常结束**（不卡、不报错、无 120s 超时）；
3. 表里有一条 `pending`，字段齐全（幂等键、绝对 `expires_at`、`tenant_id='local'`）；
4. 同一次调用**不重复建单**（唯一索引生效）；日志里**只有一条** `approval/asked`。

**C 段（不需要重新造单，手工喂结果）**
5. 喂 `approved` → 会话被 resume → 注入消息 → 模型重发 → **闸门短路放行** → 执行成功；
6. 单据转 `approved` 且 `consumed_at` 已写；**再喂一次同结果 → 无第二次副作用**；
7. 喂 `rejected` → 模型收到驳回原因（措辞让它"停"，不是"换招再试"）；
8. 造一条 `expires_at` 已过的单 → 读时被判 `expired`，界面与状态一致。

**跨天（真关机，A+C 合并）**
9. 走到第 3 步后 **杀掉 DSH 进程 → 次日重开** → 单据仍在 `pending`、收件箱还在；
10. 从第 5 步继续，全部跑通。

> **做不到第 9/10 条，一期等于没做。**

---

## 九、单据表（A3a 的落地契约）

```ts
CREATE TABLE IF NOT EXISTS <approval_task> (
  id                TEXT PRIMARY KEY,          -- uuid
  code              TEXT NOT NULL UNIQUE,      -- 人读单号 AP-YYYYMMDD-####
  tenant_id         TEXT NOT NULL DEFAULT 'local',  -- ★ 云占位（现在固定 'local'）
  session_id        TEXT NOT NULL,
  turn_id           TEXT,                      -- 发起时的回合（恢复时已失效，仅溯源）
  call_id           TEXT,                      -- 已有，锚定 ToolCard
  subject_kind      TEXT NOT NULL,             -- 'tool' | 'skill' | 'connector'
  subject_name      TEXT NOT NULL,
  subject_args_json TEXT,                      -- ★ 摘要，不存原始明文大字段
  args_truncated    INTEGER NOT NULL DEFAULT 0,
  idempotency_key   TEXT NOT NULL,             -- hash(kind + name + canonical args) ★ 短路用
  risk              TEXT NOT NULL DEFAULT 'mid',
  matched_rule      TEXT,                      -- 命中的名单项（溯源）
  decision          TEXT NOT NULL,             -- pending|approved|rejected|expired|cancelled
  decision_source   TEXT,                      -- 'local' | 'cloud'   ★ 云占位
  approver_id       TEXT,                      -- ★ 云占位
  decided_at        INTEGER,
  decision_comment  TEXT,
  consumed_at       INTEGER,                   -- ★ 短路消费后写入 ⇒ 一次性
  revision          INTEGER NOT NULL DEFAULT 0,
  schema_version    INTEGER NOT NULL DEFAULT 1,
  created_at        INTEGER NOT NULL,
  expires_at        INTEGER NOT NULL           -- ★ 绝对时间戳，绝不存"剩余时长"
);
CREATE UNIQUE INDEX idx_live ON <approval_task>(session_id, idempotency_key)
  WHERE decision = 'pending';                  -- 同一次调用不重复建单
CREATE INDEX idx_scan ON <approval_task>(decision, expires_at);
```

**短路命中条件**：`session_id = ? AND idempotency_key = ? AND decision = 'approved' AND consumed_at IS NULL`。

> 表名用 `<approval_task>` 占位：`dasep-store-sql` 的表清单里已有 `approval_task`（**建议复用它，别起第二张**），物理位置见 §七 P0-前置 1。

---

## 十、风险与「不做清单」

| # | 风险 / 不做什么 | 后果 | 对策 |
|---|---|---|---|
| **R1** | ★ 还想靠"加长 ask 超时"实现跨天 | 重启全丢（F2），做出"看起来能等、其实等不了"的假功能 | 跨天只能走单据；`ask` 保留给系统权限（分钟级） |
| **R2** | ★ 恢复时自动重放原调用 | 环境已变 ⇒ 重复副作用 | C3c 不变量：注入消息让模型重发；短路靠 `idempotency_key` |
| **R3** | ★ 把审核人写死成"本机当前用户" | 变成"本地审批功能"，接云时数据模型要重做 | 单据带 `tenant_id` / `approver_id` / `decision_source`；裁决入口收口 |
| **R4** | 两个源各自 `ask` | 同一次调用弹两次 ⇒ `asked×2 / decided×1 / 回合永久挂起` | A1b 单决策出口是**不变量**，不是优化项 |
| **R5** | 用"剩余时长"存超时 | 休眠/重启/改时区后算错 | 存绝对 `expires_at`；读时惰性判定（C6b） |
| **R6** | `deny` 被模型绕开（换工具/改参数） | 重复建单、用户被反复打扰 | 唯一索引；reason 明确"停止本轮，等通知" |
| **R7** | 单据里塞原始数据 | 违反「原始报文明文不落盘」+ 泄漏面扩大 | 只存摘要 + `args_truncated` |
| **R8** | ❌ 写 `TicketDecisionSource` 抽象 | 白写（§二） | 不写 |
| **R9** | ❌ 写上行 envelope / mock channel | 白写，没有发送方 | 不写；单据表就是 payload |
| **R10** | ❌ 写策略引擎（四层×五动作） | 本期无人调用；名单够用 | P2 |
| **R11** | ❌ 新写收件箱页面 | 复用现有授权条即可；架构上它只是 answerer 注册位 | 不写 |
| **R12** | ❌ 一期去碰 `post-execute` 人批 / 子 agent ask 冒泡 / 模型回复审核 | vendor 机制上做不到 ⇒ 白干 | P3 |

---

## 十一、待拍板（本轮真正需要定的）

1. **§七 三个前置**（单据表落点 / rbac 跨进程 / 技能语义）—— **不定就没法开工**。
2. **`deny` 的 reason 文案**：必须让模型"**停**"而不是"**换招**"。建议单测固化。
3. **恢复注入是系统消息还是用户气泡？** 建议**可见**（用户要知道"系统替我续了一次"）。
4. **单据默认超时**：建议 ≥ 24h。
5. **本地裁决入口要不要含「转交」？** 转交需审核人解析（现无主体层级）⇒ 建议**只做通过/驳回**。
6. **`idempotency_key` 是否含全量规范化 args？** 建议**含**（否则参数微改就绕过审核）。

---

## 附录 · 实测坐标

| 主题 | 文件 | 关键行 |
|---|---|---|
| ★ `PreToolDecision` 只有 4 值（无 defer） | `vendor/deepseek-harness/packages/core/tools/lib/types/index.d.ts` | 445–460 |
| ★ `tools/pre-execute` 是 async waterfall | `vendor/deepseek-harness/packages/core/tools/src/index.ts` | 153、1506 |
| ★ 技能 = 一个工具（`name: 'skill'`） | `vendor/deepseek-harness/packages/skill/tool-skill/src/index.ts` | 82、161 |
| ★ outcome 词表（非词表值归一 `unavailable`） | `vendor/deepseek-harness/packages/interaction/user-approval/src/index.ts` | 55、288 |
| ★ `askForApproval` = 内存 Promise + 120s 超时 | `dasep-common/src/types/approval-store.ts` | 87、192–232 |
| ★ `respondApproval`（现有"批"入口，C 段可对照） | 同上 | 247–257 |
| `ctx.agents.resume`（恢复会话的 API） | `vendor/deepseek-harness/packages/core/agent/lib/types/index.d.ts` | 172–184 |
| `AgentHandle`（只有 `agent` + `dispose`） | 同上 | 143–146 |
| 前端投递消息通道（`session/prompt` unary） | `dasep-desktop/src/services/client.ts` | 417、752 |
| ⚠️ `session/prompt` 重放会重复提问 | `dasep-desktop/src/services/rpc.ts` | 93 |
| RPC 方法名唯一真源 | `dasep-common/src/types/dsh-tools.types.ts` | 60–66 |
| 合流点（现有唯一决策出口） | `dasep-plugins/asset-authorization/dasep-skill-guard/src/sections/guards.ts` | 157–237（`applyVerdict`） |
| 闸门订阅点 + facts 抽取 | 同上 | 103–153 |
| 连接器工具注册（也是工具） | `dasep-plugins/connectors/dasep-connector-core/src/tool-bridge.ts` | 78–104、137 |
| 卡片内嵌审批（callId 精确匹配） | `dasep-desktop/src/components/chat/turn/ExecutionBlock.tsx` | 178–179 |
| 卡片内嵌审批按钮 | `dasep-desktop/src/components/chat/turn/ToolCard.tsx` | 291–303 |
| sqlite 底座 + 幂等建表范式 | `dasep-storage/src/db/meta-schema.ts` / `meta-store.ts` | 10–40 / 全文 |
| sqlite 已在 DSH 进程打开 | `dasep-desktop/host/dasep-meta.ts` | 56–59、478–481 |
| 启动对账范式（照抄对象） | `dasep-desktop/host/task-center/projection.ts#reconcile` | `job-bridge.ts:191, 374` |
| 跨进程公告板范式（照抄对象） | `dasep-desktop/host/cloud-link.ts` | 全文 |
| `approval_task` 已在 store-sql 表清单里 | `dasep-plugins/persistence/dasep-store-sql/README.md` | 功能清单段 |
| DSH 侧插件注册表 | `dasep-desktop/scripts/dev-all.js` | `DASEP_HOST_PLUGINS` |
| 两进程能力差异（为何只在 DSH 能拦） | 同上 | 130–147 |
