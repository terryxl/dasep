# DSH 聊天窗口健壮性设计与 DASEP 借鉴方案

> 主题：调研 DSH 原始聊天页面（`apps/web` → `@deepseek-ai/dsh-client-web` → `packages/client/ui-conversation`）
> 在「数据加载、翻页加载、错误处理、重试、兜底」上的实现，作为 DASEP 桌面端把模型访问做得更健壮的参照。
> 状态：**调研完成（2026-10-11）**；改进方向 A–E 已定并逐一实施。
> 2026-10-14 追加 F–H：链路「静默卡死」兜底（实测踩到一次首帧后卡住不动的场景，见 §5）。

---

## 一、DSH 原始聊天页面的健壮性设计（按链路分层）

DSH 把"打开历史 → 实时跟随 → 向前翻页 → 错误 → 重试 → 兜底"做成分层、且**可重试/终态严格区分**的机制：

| 层 | 文件（vendor/deepseek-harness） | 关键机制 |
|---|---|---|
| ① 连接层 | `packages/client/connection` | WebSocket 断线 → `generation` 变化；**物理重连由连接恢复驱动**（连接恢复即重开，不做死循环退避） |
| ② 物理流 | `api/gateway/client/remote-stream.ts` | 每代重开 `follow`；`RemoteStreamCarrierError` = **可重试**（观察 `carrierFailed`），其余 = **终态失败**；`restart()` 主动重开 |
| ③ 逻辑流 | `api/gateway/client/journal-stream.ts` | 打开即快照（首帧 `opened`：cursor+records+hasMore+projections）；**断点续传**（resumeCursor）；**gap 检测+自动补齐**（事件跳号→读历史页 `replaceThrough`）；**连续性断言**（页内连续/尾部对齐/范围不倒置，违例→`protocolViolation`→`failed`） |
| ④ 后端 | `api/session-controller/history.ts` | `page`：`beforeSeq` 游标 + `maxMessages`(50) + **`turnWindow` 回合完整** + `hasMore`；`follow`：snapshot + gap-free 事件流 + 可选 assistant-stream（基线 revision）；错误用 `RemoteError` 分类（bad-request / internal / not-found / agent-busy / subagent\*） |
| ⑤ UI 装配 | `client/ui-conversation/.../assembly.ts` | `replace`/`prepend`/`append`/`settle-assistant` 增量；**rAF 三次跨帧合并**高频流式（防抖 UI）；打开态 `loading→ready` |
| ⑥ UI 呈现 | `client/ui-conversation/.../skeleton/ConversationMainPanel.tsx`、`InputBar.tsx` | `openState` loading/error；error 兜底空态；错误 toast 带 `message (code)`；`pendingInteraction`；**思考/正文分离**（assistant-stream start/end + baseline） |

**DSH 的健壮性哲学**：

1. **数据连续性 > 可用性**：gap/协议违例宁可明确失败，不给错乱、缺口数据（`protocolViolation` → 终态 `failed`）。
2. **可重试与终态严格分层**：载体错误（断流/连接）→ 自动重连；业务/协议错误 → 终态并明确上报。
3. **打开即快照 + 游标续传**：首帧一次送快照（cursor + 最近页 + hasMore），后续事件流续传，天然避免"先显示一堆再消失 / 重复 / 丢中间"。
4. **回合窗口翻页**：`turnWindow` 保证向前翻页不截断 mid-turn。

---

## 二、DASEP 桌面端现状与差距

**已具备**（`dasep-desktop/src/dsh` + `components/chat/useChatSession.ts`）：

- `submit`/`cancel`/`loadMore`；`hasMore` + 向前翻页（`client.page`）。
- 思考（reasoning）分离（`reasoningOfContent`，assistant 消息单独持思考字段）。
- 30s 等待模型首次回复超时兜底（`MODEL_RESPONSE_TIMEOUT_MS`）+ 通用中文提示。
- 乐观对账（requestId）。
- RPC 401 自动重试（`rpc.ts`）。
- WS 断线**自动重连**（`src/services/stream.ts`：close → 稍后重连 → 重发所有活动 `open`）。

**差距**（对 DSH）：

| 维度 | DSH | 我们（改进前） | 说明 |
|---|---|---|---|
| 重连后数据一致性 | 断点续传 + gap 检测自动补齐 | 重发 `open` 重新快照 | 可能重复/丢中间，靠前端对账 |
| 可重试 vs 终态 | 载体错误自动重连；业务/协议终态 | 超时统一 toast"模型未响应" | 不区分，无自动重试 |
| 模型调用失败重试 | attempt 层可重试 | 无显式重试入口 | 失败即停 |
| 打开历史状态 | loading/error + 重试入口 + 空态 | 无显式 loading/error 态 | 打开即静默 |
| 翻页回合完整 | `turnWindow` | 直接按 maxMessages 切 | 可能截断 mid-turn |

---

## 三、改进方案（A–E，全部实施）

### A. 流 cursor 续传 + gap 自动补齐

- `src/services/stream.ts` / `useChatSession.ts` 记录 follow 打开的 `cursor`（`seq`）；重连后比对帧 `cursor` 与已应用的最后 `seq`。
- 事件帧 `seq` **跳号**（非 `lastSeq+1`）→ 自动用 `client.page` 重拉缺口历史页，`prepend` 式补齐后再继续接收，避免丢中间。
- 语义对齐 DSH `RemoteJournalStream`：打开快照 + 游标续传 + 缺口补齐 + 连续性断言（页内连续、范围不倒置，违例即终态错误）。

### B. 错误分层 + 重试本消息 + 中文错误

- 把错误分为两类：
  - **可重试**（网络/断流/超时/载体丢失）→ 自动重连；若消息已入会话但未产出回复，提供 **"重试本消息"** 按钮（重新 submit 同一条文本）。
  - **终态**（模型配置/权限/会话不存在/bad-request）→ 明确中文错误 + 修复入口，复用 `modelProfile.friendlyModelError`（如"API Key 无效""无法连接接口地址"）。
- 错误 toast 统一 `中文文案`，必要时附错误码用于诊断。

### C. 打开历史 loading/error/空态 + 重试

- 聊天窗口打开会话：显式 `loading`（转圈）→ `ready`；失败给 `error` 态 + **重试按钮** + 空态兜底（对齐 DSH `openState`）。

### D. 翻页带 turnWindow 回合完整

- `loadMore` 的 `page` 请求带 `turnWindow { minMessages, minTurns }`，保证向前翻页切在回合边界，不截断 mid-turn（对齐 DSH `history.ts` `paginate`）。

### E. 思考样式强化

- 思考（reasoning）与正文明显区分：独立折叠容器 + 颜色/图标，可点击展开/收起，不再与正文混排。

---

## 四、实施落点（文件）

| 方案 | 主要改动文件 |
|---|---|
| A | `dasep-desktop/src/services/stream.ts`、`dasep-desktop/src/components/chat/useChatSession.ts` |
| B | `useChatSession.ts`、聊天消息组件（重试本消息）、`modelProfile.friendlyModelError` 复用 |
| C | `useChatSession.ts`、`components/chat/ChatHistory`（loading/error/空态） |
| D | `useChatSession.ts#loadMore`（带 turnWindow） |
| E | 聊天消息组件（思考折叠样式） |

---

## 五、补充：链路「静默卡死」兜底（F/G/H，2026-10-14 实施）

线上实测到一次：界面停在「思考执行 · 共用时 1m7s」不动，Composer 卡在停止按钮，只能切会话解冻。复盘发现 A–E 存在一个**结构性盲区**：

**盲区成因**（`useChatSession.ts`）

- `MODEL_RESPONSE_TIMEOUT_MS`（30s）只覆盖「发出提问 → **首个**回复帧」这一段：`clearPending()` 在
  收到第一个流式帧 / assistant 事件时就被调用，此后不再有任何计时。
- 首帧之后若模型中途挂住（上游 provider 断流不出帧 / 工具调用卡死 / TCP 半开），
  `working` 永远是 `true` → 执行块永久停在「思考执行」扫描态。截图里的 1m7s 早过 30s，
  说明定时器已被首帧清掉、随后链路静默 —— 正好落在这个盲区。
- `src/services/stream.ts` 的自动重连**只挂在 `close` 事件**上：休眠 / 切网 / 页面冻结后的半开
  socket，`readyState` 仍是 `OPEN` 且 `close` 永不到来 → 永不重连。

**F. 帧级「链路静默」看门狗**（`useChatSession.ts`）

- `pendingToolsRef`（tool/call 与 tool/result 配对计数）+ `lastActivityAtRef`（最近一次**真实帧**，
  **不含 snapshot** —— 否则重连每次重传快照都会刷新计时，真卡死反而判不出来）。
- `working` 期间每 5s 巡检：静默 > `TURN_IDLE_TIMEOUT_MS`（90s）判卡死；若有工具在跑 / 等审批，
  阈值放宽到 `TURN_TOOL_IDLE_TIMEOUT_MS`（15min）。
- 超阈**先问一次** `dasep-tools/approvalPending`：有挂起审批 = 回合正等用户点确认，属正常等待，
  只刷新计时不兜底（避免误杀「用户离开去开会」；该探测只在跨阈值时发起，不占轮询预算）。
- 判死后的出口与 30s 超时一致：`cancel` 后端 → `reviveStreams()` 强断重连 → 清 `working`/`streaming`
  → 中文错误 + 「重试本消息」（已产生的部分文本保留在视图里，不清空）。

**G. 半开连接强断重连**（`src/services/stream.ts`、`src/services/client.ts`）

- `DshStreamClient.reconnectNow()`：摘掉旧 socket → 立刻新建 → `open` 时重发全部活动流；
  旧 socket 的 `message`/`close` 回调按 socket 身份守卫，不参与重连调度、不重复交付缓冲帧。
  经 `DshClient.reviveStreams()` 暴露给 UI 层（看门狗兜底时调用）。
- 唤醒自动重建：后台 ≥15s 回到前台、或 `online` 事件 → 重建连接（半开 socket 只能靠重建救回；
  重建幂等：上层对重复 snapshot 有 cursor 守卫、持久事件按 seq 去重）。
- **刻意不做**「无差别静默强断」：会话空闲时 DSH 本来就没有帧，定时强断会让每个空闲会话
  周期性重传整窗快照（500 条量级）。静默判定交给 F（它知道「本轮是否在执行」），
  传输层只负责「被要求时重建」与「唤醒时自救」。

**H. 快照判「本轮已中断」只记日志、不就地清执行态**

- 重连/开屏快照里 `assistantStream.activeAttempt` 缺失 = 后端没有进行中的尝试。
  但**回合刚开始、首个 token 未到时也是这个形状** —— 就地清零会误杀正常回合，
  所以此处只落一条 warn 诊断日志，真正的兜底仍交给 F（要求「确实长期无帧」才动手）。

---

## 六、相关文档

- DSH 存储/会话层：`dsh-storage-sqlite.zh.md`、`dasep-metadata-storage.zh.md`
- DSH 装配 / profile：`dsh-skill-scanning.zh.md`、`plugin.zh.md`、`architecture.zh.md`
- 我们的 RPC/传输：`tools-api.zh.md`、`ctx-injections.zh.md`
