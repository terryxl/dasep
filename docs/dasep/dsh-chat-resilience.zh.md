# DSH 聊天窗口健壮性设计与 DASEP 借鉴方案

> 主题：调研 DSH 原始聊天页面（`apps/web` → `@deepseek-ai/dsh-client-web` → `packages/client/ui-conversation`）
> 在「数据加载、翻页加载、错误处理、重试、兜底」上的实现，作为 DASEP 桌面端把模型访问做得更健壮的参照。
> 状态：**调研完成（2026-10-11）**；改进方向 A–E 已定并逐一实施。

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
- WS 断线**自动重连**（`src/dsh/stream.ts`：close → 稍后重连 → 重发所有活动 `open`）。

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

- `src/dsh/stream.ts` / `useChatSession.ts` 记录 follow 打开的 `cursor`（`seq`）；重连后比对帧 `cursor` 与已应用的最后 `seq`。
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
| A | `dasep-desktop/src/dsh/stream.ts`、`dasep-desktop/src/components/chat/useChatSession.ts` |
| B | `useChatSession.ts`、聊天消息组件（重试本消息）、`modelProfile.friendlyModelError` 复用 |
| C | `useChatSession.ts`、`components/chat/ChatHistory`（loading/error/空态） |
| D | `useChatSession.ts#loadMore`（带 turnWindow） |
| E | 聊天消息组件（思考折叠样式） |

---

## 五、相关文档

- DSH 存储/会话层：`dsh-storage-sqlite.zh.md`、`dasep-metadata-storage.zh.md`
- DSH 装配 / profile：`dsh-skill-scanning.zh.md`、`plugin.zh.md`、`architecture.zh.md`
- 我们的 RPC/传输：`tools-api.zh.md`、`ctx-injections.zh.md`
