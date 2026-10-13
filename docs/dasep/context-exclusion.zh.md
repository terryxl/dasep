# DASEP「移出模型上下文」的请求侧落地调研

> 目标：用户在消息上点「从模型上下文中移除」（`dasep_message_meta.in_context = 0`）后，
> **后续模型请求的历史里不再包含这条消息**——即"发请求前，从消息历史上过滤掉，再给大模型"。
> 状态：**功能暂缓（2026-10-13）** —— 调研已完成，但暂不实施。UI 上的「模型上下文」开关
> **已隐藏**（`ChatHistory.tsx` 的 `CONTEXT_TOGGLE_VISIBLE: boolean = false`；逻辑全部保留，
> 恢复只需把该常量改为 `true`）。结论 + 源码级依据 + 两条可行路线见下，另有 §十 两个必须满足的边界。

---

## 〇、结论摘要

1. **DSH 没有"请求时改写消息"的钩子。** 发给模型的历史是**唯一一条链路**：
   `session.deriveMessages()` → `deepFreeze` → `Object.freeze` → 请求 `messages`，并且有一条
   **不变量**在 `llm/stream` 上校验「请求 messages 必须逐字等于 `deriveMessages()`」。因此
   `llm/stream` / `agent/request` / `system-prompt/*` / 包装 adapter **全都不可用**（依据见 §二、§三）。
2. **唯一杠杆是 session surface**（`deriveMessages()` 的输出）。改它只有两条官方路径：
   - **路线 A（推荐）**：插件自有事件 + **消息投影**（`sessions.registerMessageProjection`）——
     最轻、UI 零改动，但事件类型必须带 `ignorable: true`（DSH 白名单外的妥协），且 token 计量会偏高。
   - **路线 B（最正统）**：**surface `replace`**，复用 DSH 自家 `compaction/prune` 协议——
     全部用白名单内事件类型、计量精确，但每次切换写 2 条事件、会换掉 surface 节点，前端要配合。
3. 两条路线都是**耐久**的（写进 session log），不是"只在这一次请求里过滤"。DSH 的设计原则是
   **日志即事实**：没有任何"只影响这一次调用"的消息改写口子。若坚持"请求时才过滤、不落日志"，
   只剩一条**不受支持的黑客路径**（装饰 `ctx.sessions`，见 §四·C），不建议。

---

## 一、现状（今天已有的部分）

| 层 | 现状 | 位置 |
|---|---|---|
| 存储 | `dasep_message_meta.in_context`（1=加入 / 0=移出），只在用户设置过时才建行 | `dasep-storage/src/db/meta-schema.ts:26`、`meta-store.ts:206` |
| RPC | `dasep-meta/messageMeta/setInContext` | `dasep-desktop/host/dasep-meta.ts` |
| UI | 消息操作行「链条/链条加斜线」开关，当前**只是标记**，不影响请求 | `ChatHistory.tsx#toggleContext` |

也就是说：**flag 有了、开关有了，但没人消费它**。本文解决的正是"谁来消费"。

---

## 二、请求装配链路（源码级）

```
session.deriveMessages()            ← 历史的唯一来源（surface 投影的产物）
   ↓ deepFreeze(每条) + Object.freeze(数组)
GenerateOptions.messages            ← packages/core/agent-loop/src/agent.ts:654-666
   ↓ markAgentLoopRequest(options)
ctx.waterfall('llm/stream', options, () => this.adapterStream(options, prepared))
                                    ← packages/llm/llm/src/index.ts:1140-1148
   ↓ （waterfall 只包 yield，不换 options；adapterStream 闭包的是同一个 options 引用）
adapterStream → projectedOptions    ← 内部投影：文件→handle 文本、图片→文本（仅文本模型）、tool updates
                                    ← packages/llm/llm/src/index.ts:1065-1085
   ↓ registration(provider).adapter / preparedCall.dispatch
provider HTTP 请求
```

`packages/core/agent-loop/src/invariant.ts:21-52`（`inject: ['invariants']` 的伴生插件）在
`llm/stream` 上 **prepend** 了一个校验：

- `Object.isFrozen(options)` / `Object.isFrozen(options.messages)` 必须为真；
- `JSON.stringify(options.messages) === JSON.stringify(session.deriveMessages())`，否则 fail
  （"diverges from the dispatch-time durable derivation"）。

→ 于是 `llm/stream` 上**既不能改**（数组冻结）、**也改不掉**（`next()` 闭包的是原 options，
listener 换不掉它），**且不该改**（不变量会红）。

---

## 三、被否掉的路径（附依据）

| 路径 | 为什么不成立 |
|---|---|
| `llm/stream` waterfall 里 `options.messages.filter(...)` | 数组 `deepFreeze` 过（`agent.ts:661-663`）→ 严格模式下直接抛；即使能改，`next()` 闭包的 `adapterStream(options)` 用的是**同一个** options 引用，listener 返回值无法替换它（`llm/src/index.ts:1147`）。 |
| `agent/request` waterfall | 载荷只有 `{turn, step, signal}`，返回**请求配置**（provider/model/reasoningEffort/maxTokens），**不含 messages**（`agent.ts:559`）。 |
| `agent/pre-step` waterfall | 管的是本次要**新并入**的 inbox 输入（`claimed`）与 `enter/reject`，**不是历史**（`agent.ts:277-284`）。 |
| `system-prompt/assemble` | 只能改**系统提示词**，改不了历史消息（示例：`packages/context/session-reference/src/index.ts:127`）。 |
| 自己注册一个"包装 adapter"顶掉 `llm-pi-ai` | `registerAdapter` 对已占用的 route 抛 `DUPLICATE_ADAPTER`（全有或全无，`llm/src/index.ts:390-412`）。 |
| 用 `image/offload` 投影顺手做过滤 | 它的投影是插件自有的严格契约（target 只能是 `user/message`/`tool/result`，且 `imageIndexes` 必须命中图片），无法借来删文本。 |
| DSH 是否自带"上下文排除"能力 | **没有**。`KNOWN_SESSION_EVENT_TYPES` 全表 + `packages/context/*`（time/session-reference/file-reference 等）都只有"往上下文里加"的机制。 |

---

## 四、可行路线

### 路线 A（推荐）：插件自有事件 + 消息投影

**机制**：`sessions.registerMessageProjection(projection)`（`packages/core/session/src/index.ts:942`）。
投影是"插件自有事件的**纯解释器**"：事件进入 fold 时被调用，返回**按原始 seq 键控的改写后消息**；
**节点成员与消息 identity 不变**（`surface.ts:34-47`）。官方同构实现 = `image/offload`
（"Permanently omit selected input-image occurrences from subsequent model requests"）。

**关键发现（反直觉，但已核实）**：投影的查找就是
`projections.find(item => item.type === event.type)`（`surface.ts:529-531`），
**先于**白名单检查；`MESSAGE_PROJECTION_EVENT_TYPES`（当前只有 `image/offload`）**只决定"缺投影时是否报错"**，
**不阻止**我们为自己的类型应用投影。所以我们对自有类型注册投影 → 会被调用。

**代价 / 约束**：事件类型不在 DSH 的 `KNOWN_SESSION_EVENT_TYPES` 里；读路径对**未知类型**是
"必须带 `ignorable: true` 才放行，否则 `throw`"（`packages/session/session-format-v3-to-v4/src/validation.ts:59-63`；
`surface.ts:309-313` 同款）。所以我们的排除事件必须标记 `ignorable: true`。
其含义是"该事件丢失也不影响重建"——严格说我们**略有越界**（丢事件的后果是"这条消息又回到上下文"，
即功能退化为不生效，而非读错日志）。这是路线 A 唯一的"味道不对"之处。

**可做的效果边界**：
- 投影只能**改写消息内容**，不能把 `user/message` 整条摘掉
  （`deriveEventMessage` 对 `user/message` 是 `return event.data` 逐字返回；只有
  `system`/`developer`/`assistant` 的空内容才会 derive 成 `null` 而消失 —— `surface.ts:130-145`）。
- 因此建议把被移除的消息改写成**短占位**（如 `（该消息已移出模型上下文）`）。这同时**保持了轮次结构合法**
  （不会出现"assistant 回复前面没有 user"这类可能被部分 provider 拒绝的历史）。
- 另有一处**已知漂移**：token-meter 的 surface fold 用 `deriveEventMessage(event)`
  **不带投影**计价（`packages/llm/token-meter/src/surface-projection.ts:79`），
  所以被改写掉的体积仍会被算进上下文压力（偏高 → 可能提前触发压缩）。仅影响阈值，不影响正确性。

**写入侧**：切换时 append 一条我们的事件（形如
`{ type: 'dasep/context-exclude', data: { targets: [{ seq, excluded: true }] }, ignorable: true }`）
到该会话（`ctx.sessions.get(sessionId)` → `session.append(...)`）。因为事件按**原始节点 seq** 记录，
反复切换只需追加新事件、由投影按最后状态重算（**幂等**，不像 replace 那样不断换节点）。

**前端影响**：**几乎为零**。我们的聊天页渲染的是 **DSH 原始事件**（`useChatSession.ts` 的
`applyEvent` 直接读 `rec.data`），不走 `deriveMessages()`，所以投影不会改到界面上的原文；
继续用 sqlite 的 `in_context` 驱动那颗开关图标即可。

---

### 路线 B（最正统）：surface `replace`，复用 `compaction/prune` 协议

**机制**：把"移出上下文"表达为**表面替换**——与 DSH 自家的
`compaction-tool-result-pruner` 完全同构（`packages/compaction/compaction-tool-result-pruner/src/index.ts:150-170`）：

```ts
session.append('compaction/prune', {                 // 影子定价事件（令牌计量协议）
  shadowedRange: { start: seq, end: seq },
  shadowedSeqs: [seq],
  shadowedTokenCount: ctx.tokenMeter.estimateMessage(original),
})
session.append('user/message', { ...event.data, message: replaced }, {
  surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
  sourceEventSeqs: [seq],
})
```

- 载荷契约：`packages/compaction/compaction/src/types.ts:82-95`；替换语义：
  `surface.ts#replacementRange / assertSourceEventReferences`。
- **优点**：全部用白名单内的事件类型 → **不需要 `ignorable`**，零契约偏差；token 计量**精确**
  （影子定价协议就是为此设计的）；可以把节点换成**空 `system/message`**，让它在模型侧**真正消失**。
- **缺点**：每次切换 = 2 条事件；**会换掉 surface 节点**（`nodes` 里那条 seq 被新 seq 取代）；
  反复切换要在"当前节点 seq"上再做替换，逻辑更绕。
- **前端要配合**：`replace` 会把被替换的 seq 从渲染列表移除，而替换节点 seq 更大、会落到列表**末尾**
  → 需要让前端识别"这是上下文排除型替换"（例如替换事件的 `data.source.kind` 打标），
  **保留原气泡原位置显示**（原文仍在日志里），并忽略替换节气泡。改动集中在
  `useChatSession.ts` 的 `surfaceOp=replace` 分支（现约 577 行）。

---

### 路线 C（不推荐）：装饰 `ctx.sessions`，在 `deriveMessages()` 出口过滤

理论上可以包一层 Session，让 `deriveMessages()` 返回过滤后的数组——这是唯一"真正请求时过滤、
不写日志"的做法。**但不可取**：agent 持有自己的 session 引用、不变量又从
`ctx.sessions.get(sessionId)` 现取一份（`invariant.ts:32`），两处视图一旦不一致，不变量立刻红
（dev 下直接 fail）；且这属于篡改 DSH 服务，任何上游改动都会踩空。列在这里只为说明"为什么不做"。

---

## 五、状态真源：sqlite 还是 session log？

这是必须一起定的问题，因为两条路线的"事实"都在 **session log** 里，而我们现在的开关状态在 **sqlite**：

- **双写**（最省事）：点开关时 ① 写 `in_context`（sqlite，供 UI 图标/侧栏）② append 事件（供投影）。
  风险：两处可能不一致（事件写失败、会话被 fork/回放、外部改库）。
- **以日志为准、sqlite 作缓存**：UI 状态由 fold 出来的投影结果推导。最干净，但要动前端的
  "消息元数据"读路径（现在是 `listMessageMetaBySession` 一次性下发）。
- **先只读日志、sqlite 继续只做别的元数据**（标签/收藏/摘要）：改动面最小。

建议**分期**：第一步双写（功能先跑通），第二步把"是否在上下文"的真源迁到日志。

---

## 六、实施建议（分期）

| 阶段 | 内容 | 交付 |
|---|---|---|
| P0 验证（半天） | 在 `dasep-desktop/host/dasep-meta.ts`（已在 DSH 进程内）注册一个投影 + 一条测试事件，**用 `session.deriveMessages()` 比对**：投影响、界面不变、`llm` 请求里确实少了/改了这条消息 | 一个可回滚的探针 + 实测结论 |
| P1 功能（1~2 天，路线 A） | 事件类型 `dasep/context-exclude` + 投影（占位改写）+ `setInContext` 时 append + 双写 | 「移出上下文」真正生效 |
| P2 打磨 | 占位文案 / 是否保留轮次结构 / sqlite→日志 真源迁移 / token-meter 漂移是否要补 | — |
| P3（可选，路线 B） | 若要求"零契约偏差"或"整条从模型侧消失"，再切到 surface replace + 前端配合 | — |

---

## 七、待确认

1. **要"占位"还是"消失"**：占位（`（该消息已移出模型上下文）`）保住轮次结构、最稳；消失更彻底但可能
   产生不合法的消息序列（部分 provider 对 role 交替有要求）。
2. **反复切换**是否常见？（影响 A/B 的选择：A 幂等更稳，B 每次换节点）
3. 上下文压力计数（token-meter）偏高**是否可接受**；要精确就得走 B。
4. 是否接受写 session log（用户可见的"会话历史事件"多一类）；若不可接受，只能上路线 C（不建议）。

---

## 八、源码索引（便于复查）

| 事实 | 位置 |
|---|---|
| 历史唯一来源 / 冻结 / 装配 | `packages/core/agent-loop/src/agent.ts:654-666` |
| 请求-resconstruction 不变量（frozen + 逐字等于 derived） | `packages/core/agent-loop/src/invariant.ts:21-52` |
| `llm/stream` waterfall 与 `adapterStream(options)` 闭包 | `packages/llm/llm/src/index.ts:1140-1148` |
| `LlmRuntime` 内部请求投影（file/image/tool-update） | `packages/llm/llm/src/index.ts:1065-1085` |
| `registerAdapter` 重复 route 抛错 | `packages/llm/llm/src/index.ts:390-412` |
| `deriveMessages()`（surface 派生 + 缓存） | `packages/core/session/src/index.ts:845-880` |
| 投影契约 `SessionMessageProjection` | `packages/core/session/src/surface.ts:22-47` |
| 投影查找 + 白名单报错 | `packages/core/session/src/surface.ts:521-556` |
| `deriveEventMessage`（空内容才丢弃） | `packages/core/session/src/surface.ts:121-160` |
| `registerMessageProjection` | `packages/core/session/src/index.ts:942` |
| `MESSAGE_PROJECTION_EVENT_TYPES = ['image/offload']` | `packages/core/session/src/known-event-types.ts:85-88` |
| 未知事件类型必须 `ignorable` | `packages/session/session-format-v3-to-v4/src/validation.ts:59-63` |
| 官方投影样例 | `packages/compaction/compaction-image-offload/src/projection.ts` |
| surface replace 样例（可套用） | `packages/compaction/compaction-tool-result-pruner/src/index.ts:150-170` |
| `compaction/prune` 载荷契约 | `packages/compaction/compaction/src/types.ts:82-95` |
| token-meter 用**原始**内容计价 | `packages/llm/token-meter/src/surface-projection.ts:79` |

---

## 九、相关文档

- 元数据表与 RPC：`dasep-metadata-storage.zh.md`
- DSH 存储（共库 / WAL）：`dsh-storage-sqlite.zh.md`
- DSH 能力边界：`dsh-capability.zh.md`

---

## 十、两个必须满足的边界（2026-10-13 追加 · 用户提出）

即便将来落地本功能，这两条也必须在设计里一并满足 —— 它们是「上下文过滤」与「既有链路」的交叉点。

### 10.1 被「引用回复」的消息：**豁免**，即使被移出也要进上下文

- 现状：引用关系**编码在文本里**，被引用的原消息靠 `seq` 定位、靠「完整内容见上文」提示模型去看历史：
  `<quote seq="12" role="assistant" from="history">…摘录…</quote>` + `(引用自本会话历史，完整内容见上文)`
  （`components/chat/quoteCodec.ts`）。摘录是**有界片段**（≤800 字整段内联，超长收成「首 600 + 尾 200」）。
- 问题：若被引用的原消息同时被标了「移出上下文」，引用块说「见上文」、而上文却已被替换成占位 → 断裂。
- 规则：**引用 = 上下文豁免**。计算排除集时先扫出所有 `<quote seq=…>` 出现过的 seq，
  从排除集里剔除（连同其原消息）。`splitQuote()` 已经能解析 `seq`，可直接复用。
- 落点：投影 fold 是纯函数，可先遍历事件收集「被引用集」再决定改写谁；
  也可在 append 排除事件时把被引用集算好写进 payload（更省，但会随新引用过期）。

### 10.2 「重新生成」不能出问题

- 事实：重新生成会把**上一轮**标记为「废弃」= `hidden=1` + **`in_context=0`**
  （`components/chat/ChatHistory.tsx:323-337`，注释原文：「移出模型上下文：否则重发同一提问后，
  模型会同时看到『被废弃的回答』和『新回答』」）→ **`in_context=0` 已被重新生成流程复用**。
- 一旦 `in_context=0` 真的驱动请求侧过滤，重新生成的语义会自动变正确（只看新轮）——这正是该注释的意图。
- 但两个坑必须处理：
  1. **手动切换 vs 重新生成写入，来源要分开**：前者是「我不要它了」，后者是「这轮被新轮取代」。
     走路线 A（自有事件）时，排除事件由 UI toggle 写入，**重新生成不会自动写** → 需同步补写，
     否则「重新生成」在模型侧失效（旧轮仍在上下文）。
  2. **叠加态**（用户先移出、再对同一轮重新生成）：规则建议**以最后一轮为准，重新生成前先清掉该轮的
     排除标记**再重发，避免新旧标记打架。
- 10.1 的「引用豁免」在此同样适用：被引用过的旧轮，不应因重新生成而彻底消失。
