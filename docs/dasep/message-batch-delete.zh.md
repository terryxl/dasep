# 会话消息批量删除实现方案（插件 + surface replace）

> 目标：为 DASEP 实现「会话内消息批量删除」能力。
> **原则：不改 DSH 源码**
>
> （
>
> `vendor/deepseek-harness`
>
> ）。
> 本文为调研结论 + 实现方案 + 改动点清单，供开发落地与评审使用。
> 状态：
>
> **已实施（2026-10-14，插件方案）**
>
> ；本版取代早期「纯前端隐藏」方案（见 § 六被否决路径）。
> 关联代码：
>
> `dasep-desktop/host/dasep-message-delete.ts`
>
> 、
>
> `dasep-frontend.patch.yml`
>
> 、
> `dasep-desktop/src/services/client.ts`
>
> 、
>
> `dasep-desktop/src/pages/Chat.tsx`
>
> 、
> `dasep-desktop/src/components/chat/ChatHistory.tsx`
>
> 。



***

## 〇、结论摘要



1. **DSH 没有消息级删除 / 替换端点**（`session-controller` 只有 create/rename/fork/prompt/

   updateQueue/cancel/selectModel/attachment）；会话是追加式不可变日志，官方没有「删一条消息」的 API。

2. `feedback/message-delete`**&#x20;与本需求无关**：那是「消息反馈条目」的删除（点赞 / 评分等），

   不携带 surface 位置、不进模型上下文（详见 § 一.2）。

3. **官方唯一能把「一段消息从模型上下文移除」的机制 = surface replace 协议**（compaction 系）：

   append 一个 `compaction/prune` 影子定价事件 + 一个带

   `surfaceOp: { op: 'replace', startSeq, endSeq }` + `sourceEventSeqs` 的替换事件。

   空内容 `system/message` 被投影为 null → 该节点从模型请求里消失。

4. **因此注册独立 DSH 插件**（同 `dasep-session-delete` 形态）：`dasep-message-delete`，

   按上述协议把选中消息逐条替换为空 `system/message` —— **模型上下文真移除**。

5. **视图移除零新代码**：前端 `useChatSession#applyEvent` 已原生处理 `surfaceOp=replace`

   （为 compaction 折叠前缀而建），收到替换事件即把 seq∈\[startSeq,endSeq] 的消息从视图移除；

   替换事件本身（空 system/message）不渲染气泡。重开 / 切回会话同样生效（事件流重放）。

6. **同步清理 `dasep_message_meta` 行**：删除成功的消息，其收藏/标签/投票/摘要/隐藏标记

   一并清除（与会话删除 clearMeta 同口径），避免「幽灵行」——消息已不在视图、meta 却残留，

   可被收藏列表等场景读到。

7. **边界（必须知道）**：原始 user/assistant 事件仍在 DSH 日志（追加式日志即事实源，可审计）；

   「删除」= 模型上下文移除 + 视图隐藏 + 元数据清理，DSH 架构下没有也不应有物理抹除。



***

## 一、调研结论（源码级）

### 1.1 DSH 无消息级删除端点

`packages/api/session-controller/src/commands.ts` 全方法核对：只有

`create / selectModel / rename / fork / prompt / attachment / updateQueue / cancel`。

`session/prompt` 只能**追加**事件；历史唯一来源是日志 fold 出的 surface，无任何改写 / 删除口子

（与 `context-exclusion.zh.md` § 二 /§ 三的逐层核实一致）。



| 事实            | 结论                                   | 证据                                                                             |
| ------------- | ------------------------------------ | ------------------------------------------------------------------------------ |
| 无消息删除端点       | `session-controller` 全方法无删除          | `api/session-controller/src/commands.ts`                                       |
| 会话为追加式不可变日志   | `seq = log.length` 连续性契约；append 只增不改 | `core/session/src/index.ts`（`get seq()` 681 行、`append` 722 行）                  |
| 从模型上下文移除的唯一机制 | surface replace 协议（compaction 系）     | `compaction/compaction-tool-result-pruner/src/index.ts#pruneSession` 136-183 行 |

### 1.2 `feedback/message-delete` 与本需求无关（曾引起注意，已排除）

`packages/feedback/message-feedback/src/index.ts` 的 `currentItems()`（97-115 行）证实：

`feedback/message-put` / `feedback/message-delete` 操作的是**反馈条目 Map**（点赞、评分等），

语义是「put→set /delete→从 Map 移除」。README 明确：它**不携带 surface 位置、不进入**

**模型上下文**。与会话历史删除无关。

### 1.3 surface replace 协议（官方模板 = compaction-tool-result-pruner）

官方 `pruneSession()`（`compaction/compaction-tool-result-pruner/src/index.ts` 136-183 行）

对每个超预算 tool/result 节点：



```
session.append('compaction/prune', {
  shadowedRange: { start: seq, end: seq },
  shadowedSeqs: [seq],
  shadowedTokenCount: this.ctx.tokenMeter.estimateMessage(original),
})
session.append('tool/result', { ...event.data, message }, {
  surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
  sourceEventSeqs: [seq],
})
```

关键机制（`core/session/src/surface.ts`）：



* `deriveEventMessage`**（120-158 行）**：`system/developer/assistant` 的**空 content → null**，

  该节点从 `deriveMessages()` 输出消失 = 模型请求里真正删除。这正是我们的替换载体：

  append 空 `system/message`，节点留在 surface（位置占位）但不再产生模型消息。

* `assertSourceEventReferences`**（336-371 行）**：`sourceEventSeqs` 必须覆盖所有被影射节点；

  `assistant/message` **本身**不能携带 sourceEventSeqs（内嵌源流），但我们的替换事件用

  `system/message` 类型，不受此限 —— **可以替换 assistant 节点**。

* `assertToolResultRewrite`**（462-491 行）**：`tool/result` 的替换只能改 content 且只影射单节点；

  我们的替换类型是 `system/message`，不经过此约束。

* `assertSystemHeadRewrite`**（499-513 行）**：节点 0（系统提示词）只能被 `system/message`

  单节点替换；聊天消息不可能命中节点 0，天然安全。

* `Session.append`**（**`core/session/src/index.ts`**&#x20;722-753 行）**：surface 事件必须带

  `surfaceOp`（`SurfaceIntent<T>`），append 内部做序列化 + surface 契约 + source 覆盖 +

  位置有效性全套权威校验，失败即抛 —— 插件对协议违规会如实报错。

### 1.4 前端已原生兼容 replace（关键复用点）

`dasep-desktop/src/components/chat/useChatSession.ts` 626-634 行：



```
const op = asRecord(rec.surfaceOp);
if (op && asStr(op.op) === "replace") {
  const start = asNum(op.startSeq);
  const end = asNum(op.endSeq);
  if (start !== undefined && end !== undefined) {
    durableRef.current = durableRef.current.filter((e) => e.seq === null || e.seq < start || e.seq > end);
  }
}
```



* 收到 `surfaceOp=replace` 事件 → 移除视图中 seq∈\[startSeq,endSeq] 的已渲染消息

  （这条链路为 compaction 折叠前缀而建，删除替换事件同路径生效）。

* `eventToEntry` 只认 `user/message` / `assistant/message`；`system/message` 返回 null

  → 替换节点不渲染气泡。

* `ChatMessage.messageId`：`user/message` → `data.id`；`assistant/message` → `data.message.id`

  （380-390 行）—— 插件按同一口径定位。



***

## 二、方案

### 2.1 语义

「删除一条消息」= 把该消息的 **surface 节点替换为空&#x20;**`system/message`：



* **模型上下文**：被删节点从 `deriveMessages()` 输出消失（真移除）。

* **视图**：前端收到 replace 事件自动移除该消息（无需新代码）。

* **日志**：原始 user/assistant 事件保留（append-only，可审计）；新增 compaction/prune +

  替换事件，seq 连续，不重写任何既有事件 —— 与官方 compaction 完全同构。

* **幂等**：已被删除 / 折叠 / 不存在的 messageId → 不在 `surface.nodes` → 跳过（返回 missing）。

### 2.2 架构



```
Chat.tsx bulkDelete（多选确认框）
  └─ rpc.removeMessages(sessionId, messageIds)          # src/services/client.ts（channel=dasep-message）
       └─ POST /api/dasep-message/removeMany            # host/dasep-message-delete.ts（DSH 插件）
            ├─ ctx.sessions.get(sessionId)              # live Session（服务名 'sessions'）
            ├─ 遍历 session.surface.nodes → eventAt(seq) → 按 messageId 定位目标节点
            ├─ 逐条 append('compaction/prune', …)       # 影子定价（tokenMeter.estimateMessage）
            └─ 逐条 append('system/message', { message:{role:'system',content:[]} },
                           { surfaceOp:{op:'replace',startSeq,endSeq}, sourceEventSeqs:[seq] })
                 ↓ 事件流推回前端
                 useChatSession#applyEvent（surfaceOp=replace → 视图移除被删消息）   # 现成
```

### 2.3 插件（host/dasep-message-delete.ts）



* `name: 'dasep-message-delete'`；`inject: ['webServer', 'sessions', 'tokenMeter', 'connection']`。

* 路由：`/api/dasep-message/*`（prefix），仅 `removeMany`；`connection.requestRejection`

  同官方鉴权裁决（与 dasep-session-delete 同款）。

* 参数校验：`sessionId`（`^[\w-]{1,64}$`）、`messageIds`（1\~200 个，`^[\w.-]{1,128}$`）。

* 定位：`session.surface.nodes`（当前 surface 顺序）→ `session.eventAt(seq)` →

  `user/message` → `data.id`、`assistant/message` → `data.message.id`。

* 逐条：`compaction/prune`（`shadowedRange={start:seq,end:seq}`、`shadowedSeqs:[seq]`、

  `shadowedTokenCount=tokenMeter.estimateMessage(original)`）→

  `system/message` 空内容 + `surfaceOp replace` + `sourceEventSeqs:[seq]`。

* 清理：删除成功后统一 `getMessageMetaStore().remove(sessionId, messageId)`（逐条幂等、

  DAO 未初始化 / 单步失败不阻断，与 dasep-session-delete#clearMeta 同口径）。

* 返回 `{ removed, missing }`；`missing` = 请求但不在 surface 的 id（幂等跳过）。

* 会话未运行（未打开 / 已归档）→ `SESSION_NOT_FOUND`（前端提示重开会话）。

### 2.4 前端接线



* `src/services/client.ts`：`removeMessages(sessionId, messageIds)` →

  `dasep-message/removeMany`（channel 常量镜像 `DASEP_MESSAGE_DELETE_CHANNEL`）。

* `pages/Chat.tsx`：


  * `bulkDelete`：过滤已落库（`messageId` 非空）→ `rpc.removeMessages` → 按 `removed/missing`

    toast；`SESSION_NOT_FOUND` 提示「会话已关闭，请重新打开后再删除」。

  * 多选 delete 模式 action（恢复）：弹 `ConfirmDialog` 二次确认 → 确认后 `bulkDelete()`。

* `components/chat/ChatHistory.tsx`：恢复两处删除入口 —— 消息行「垃圾桶」按钮 +

  更多菜单「删除」项（均 `onRequestSelect?.("delete")` 进入多选）。

* `useMessageSelection.ts`：`SelectionMode` 已含 `"delete"`（预留，零改动）。



***

## 三、改动清单



| 文件                                                  | 改动                                                              |
| --------------------------------------------------- | --------------------------------------------------------------- |
| `dasep-desktop/host/dasep-message-delete.ts`        | **新增**：DSH 插件（removeMany，surface replace 协议）                    |
| `dasep-desktop/host/dasep-frontend.patch.yml`       | 注册 `dasep-message-delete` 插件行                                   |
| `dasep-desktop/src/services/client.ts`                   | `removeMessages` 方法 + channel 常量                                |
| `dasep-desktop/src/pages/Chat.tsx`                  | `bulkDelete` 改调 `removeMessages`；恢复删除 action + ConfirmDialog 接线 |
| `dasep-desktop/src/components/chat/ChatHistory.tsx` | 恢复消息行删除按钮 + 菜单「删除」项                                             |
| `docs/dasep/message-batch-delete.zh.md`             | 本方案文档                                                           |

零改动：DSH 源码、`dasep-meta.ts` / DAO / 表结构、`useMessageSelection.ts`、`useChatSession.ts`。



***

## 四、验证



1. `pnpm dev:all` 启动 → 打开会话 → 多选若干轮（勾选提问 + 回复）→ 「删除对话」→ 确认。

2. **视图**：确认后选中的消息立即消失；无残留气泡（替换节点不渲染）。

3. **模型上下文**：删除后继续提问，模型不再引用被删内容（或观察后端 deriveMessages 输出）。

4. **持久性**：切走再切回 / 重开会话，被删消息不再出现（事件流重放 replace 同样移除）。

5. **幂等**：对同一批再删一次 → 全部 missing，不报错、无副作用。

6. **异常**：会话归档后删除 → `SESSION_NOT_FOUND` 提示；消息未落库（乐观条目）→ 前端拦截提示。

7. **回归**：重新生成（persistHidden 通道不变）、收藏 / 取消收藏、引用跳转、新会话中继续。

> 注：dev 启动失败的既有问题（msedgewebview2 被搜狗输入法注入崩溃）与本次改动无关，
> 需先切微软拼音 / 升级搜狗再跑端到端验证；代码层已通过 typecheck。



***

## 五、边界与风险



| 项                   | 说明                                                           | 处置                                 |
| ------------------- | ------------------------------------------------------------ | ---------------------------------- |
| 日志保留原文              | append-only，原始 user/assistant 事件仍可审计                         | 设计使然，非缺陷；文档明示                      |
| 删除仅作用于 live session | append 需要 Session 实例；删除入口只在打开的聊天页                            | 满足前提；未打开报 `SESSION_NOT_FOUND` 引导重开 |
| 影子定价                | `compaction/prune` 的 `shadowedTokenCount` 用 tokenMeter 启发式估价 | 与官方 prune 同协议；缺失时按 0 兜底（仅影响记账精度）   |
| 正在执行的 turn          | 删除与进行中的请求并发：请求用已冻结投影，不受影响；下一请求自动不含被删消息                       | 可接受                                |
| 引用失效                | 被删消息被其它消息引用 → 引用卡仍在、跳转失败                                     | 与 compaction 折叠后引用失效同语义，可接受        |
| 与「重新生成」的关系          | 重新生成走 `meta.hidden` 落库（视图软隐藏），删除走 surface replace（上下文移除）     | 两通道互不干扰；删除后消息不在 surface，重新生成不受影响   |



***

## 六、被否决的路径



* **纯前端隐藏（早期方案）**：只写 `dasep_message_meta.hidden=1` + `in_context=0`，消息

  仍在**模型上下文**里，模型仍会看到 / 引用被删内容 —— 用户判定「不好用」，否决。

* **改 DSH 日志删消息**（重写 JSONL / 拆段重写 generation）：破坏 seq 连续性、投影与

  compaction 检查点，DSH 无任何 API 支持，属篡改服务 —— 不做。

* `feedback/message-delete`：反馈条目删除，与会话历史无关（§ 一.2）—— 不可用。



***

## 七、参考源码位置



* `core/session/src/index.ts`：`Session.append` 722-753、`get surface()` 452、`eventAt()` 635、

  `SessionStore.get()` 1227（服务名 `sessions`）

* `core/session/src/surface.ts`：`deriveEventMessage` 120-158、`assertSourceEventReferences` 336-371、

  `assertToolResultRewrite` 462-491、`assertSystemHeadRewrite` 499-513

* `compaction/compaction-tool-result-pruner/src/index.ts`：`pruneSession()` 136-183（replace 官方模板）

* `compaction/compaction/src/types.ts`：82-95（`compaction/prune` 载荷契约）

* `llm/token-meter/src/index.ts`：101-111（服务名 `tokenMeter`）、214（`estimateMessage`）

* `feedback/message-feedback/src/index.ts`：`currentItems()` 97-115（排除证据）

* `api/session-controller/src/commands.ts`（无删除端点，全方法核对）

* `dasep-desktop/src/components/chat/useChatSession.ts`：626-634（replace 视图移除）、

  377-392（messageId 口径）、69-73（ChatMessage.messageId）

***

## 八、修订：v4 载体配方（2026-11-04，恢复写入）

> 本节取代 §〇/§二 中「替换为空 `system/message`」的旧写法。旧写法在 DSH v4 日志格式下
> 会「写时无感、读时整份 corrupt」（2026-11-03 小丽/管家单聊事故），曾于 2026-11-03
> 整体停写（fail-closed，一律返回 `MESSAGE_DELETE_UNSUPPORTED`）。本配方恢复写入，
> **全部为 dasep 自研代码（`host/dasep-message-delete.ts`），零第三方插件依赖**。

### 8.1 载体形状（与官方 compaction checkpoint 同形）

对每段连续目标区间（surface 上相邻的目标合并成一个扇区）追加一条 **turn-less
`user/message` 载体**：

```ts
session.append('user/message', {
  id: randomUUID(),
  role: 'user',
  source: { kind: 'dasep-message-delete' },
  content: [{ type: 'text', text: '\u200B' }],   // 单个零宽空格
}, {
  surfaceOp: { op: 'replace', startSeq, endSeq },
  sourceEventSeqs: [...被遮蔽的全部 surface 节点 seq],
})
```

官方模板 = `compaction/compaction-basic/src/region.ts#commitCompactionBody`（compaction 的
checkpoint 就是一条带 `surfaceOp replace` + `sourceEventSeqs` 的 `user/message`）。

### 8.2 为什么这三个选择是安全的（vendor 源码级依据）

1. **载体类型必须是 `user/message`**：它是 v4 里**唯一 turn-free** 的 surface 类型
   （`system/message` 要求 `source.kind==='system-prompt'` + 当前打开的 turn/step；
   `assistant/message` 的 surface replace 不许带 `sourceEventSeqs`）。读侧
   `assertMessageEventShape`（core/session/src/index.ts 336-385）对 user/message 只要求
   `id` / `role:'user'` / `source.kind` 非空 / `content` 数组——全满足。
2. **绝不开合成 turn+step**：外部开的回合号会被 agent loop 的下一个真实回合复用，
   冷读报 `turn/start does not open the expected turn`，且按回合号隐藏的客户端会把被
   复用的真实回合整轮吞掉（2026-11-03 事故机制）。
3. **内容是单个零宽空格**：空内容数组会被网关 400（user message must have content）；
   可读标记（如「已删除」）会被模型复述。零宽空格对校验器非空、对模型无字面文本。
   代价：模型可能把载体读成一条空白 user 消息（与官方 compaction checkpoint 留一条
   可见占位同一量级的妥协）。

### 8.3 各层表现

| 层 | 行为 |
| --- | --- |
| 模型上下文 | 被遮蔽节点从 `deriveMessages()` 消失；下一轮请求不再包含被删内容 |
| 视图（主程序 + 员工模块） | `eventToEntry` / `chatProjection` 只渲染 `source.kind==='user'` 的 user/message → 载体不渲染；replace 区间由 `collectReplaceRanges`+`dropReplaced` 折叠，刷新/切回/重开不复活 |
| DSH 日志 | 只追加、不重写；原始事件保留可审计（append-only 语义不变） |
| `dasep_message_meta` | 删除成功后逐条 `remove(sessionId, messageId)`（幂等、fail-open） |
| 持久化 | append 后调 `sessions.flush(session)` 等检查点（fail-open，失败由 DSH 检查点策略兜底） |
| `dasep_session_message` 镜像 | 行主键为自生成 UUID、无 DSH messageId 列，**无法按条删除**；该镜像只服务检索/交接摘要，不影响显示与模型上下文（已知残影边界） |

### 8.4 实现与验证

* 实现：`dasep-desktop/host/dasep-message-delete.ts`（2026-11-04 版）；前端零改动
  （主程序 `Chat.tsx#bulkDelete` 与员工模块 `ChatPanel#handleDeleteMessages` 契约不变）。
* 同形状外部参照：开源插件 `dsh-delete-turn`（DDDMUC，npm 0.2.0，MIT）——其载体配方
  （turn-less user/message + 零宽空格 + source 自标记 + 多选扇区合并）与本方案互相印证；
  经评估**不引入**（其 UI 面向官方 DSH web 界面，宿主路由语义与 DASEP 前端契约不匹配）。
* 验证步骤沿用 §四，另加两条：
  9. **冷读不 corrupt**：删除后完全重启 DSH，重开该会话——消息仍隐藏、会话正常打开
     （对照 2026-11-03 事故的回归项）。
  10. **模型不再引用**：删除整轮后继续提问，模型不出现被删内容（上下文级验证）。
### 8.5 显示层对齐（2026-11-04 补：调用链「请求底座」重构口径）

删除落地后用户在「推理链路 → 请求底座」面板里仍看到被删消息——**显示层假象**，真上下文
（`deriveMessages()` → 模型请求）已不含被删内容（可用 `scratch/dump-session.mjs` 解日志验证
`source.kind='dasep-message-delete'` 载体与 `surfaceOp.replace` 存在）。两处修复：

* `dasep-component/.../chain/chainEntries.ts`：`toChainWithContext` 重构「发送给模型的上下文」时
  ① 遇 `surfaceOp=replace` 把 `[startSeq,endSeq]` 内已累积条目移出（`CtxItem` 增加可选 `seq`）；
  ② 跳过删除载体（`source.kind='dasep-message-delete'`）——它此前被当成 inject 渲染成空白
  「【上下文】」行。⚠️ replace 分支必须在载体检查**之前**（载体自带 surfaceOp，先 return 永远清不到，
  测试实测踩中）。
* `useChatSession.ts`：快照重放（`loadChain`，复用 `collectReplaceRanges`）与增量路径（`applyEvent`，
  过滤 `chainBufRef`）都把被遮蔽 seq 的链条目剔除——链路 tab 不再显示已删消息。

锁定测试：`tests/chain-entries.test.ts`「消息删除把被遮蔽条目移出重构，载体本身跳过」。
