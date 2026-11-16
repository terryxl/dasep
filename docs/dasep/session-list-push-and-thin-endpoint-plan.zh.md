# `session/list` 收敛方案 v3：DSH 状态机移植 + 共享层落位

> 两条硬约束（用户定）：
> **① 主任务对话与数字员工共用的东西一律放上层公共模块（`@dasep-ai/component`），不进 `dasep-desktop`；**
> **② list 的获取机制完全按 DSH 的实现方式，不自创节流/缓存/补刷。**
>
> v1/v2 的错已改：全量一次是设计（冷标题靠 `projections` 落）；B 案保留 `title` 键。

---

## 0. 结论

1. **状态机整体照 `ClientSessions` 移植**（`manager.ts`）：`phase` + 单飞 + 变更日志重放 + `mergeOrderedBaseline` + `applyMutation` 五条语义。拉取只由 `$events` 的 `ready` 触发一次。
2. **落位**：状态机、`$events` 客户端、选择器全部进 `@dasep-ai/component`；`dasep-desktop` 与 `dasep-employee/frontend` **只 import**，不再持有任何 list 拉取逻辑。
3. **删掉我们自创的机制**：`sessionListThrottle.ts`（指纹 / 复用窗口 / 未变计数）、`aux` 参数、`AUX_TTL_MS`、`force`、`inflightForce`。DSH 没有这些，它靠「连接一次基线 + 增量推送」天然不重复。
4. **B 案**只裁 14 个零消费投影键，保留 `title` + `sessionListMetadata`（vendor 明确允许 partial block）。

---

## 1. 分层归属（先定这个，再谈改法）

现有先例已经摆在那：`sessionActivityStore` 的真源在 `@dasep-ai/component/src/chat-view/store/sessionActivityStore.ts`，`dasep-desktop/src/store/sessionActivityStore.ts` 只是一层 `export ... from`（注释写明「真源放组件库，壳只保留转发」）。新代码照这个先例走。

| 层 | 路径 | 允许放什么 | 本项目现状 |
|---|---|---|---|
| **公共 UI 数据层** | `dasep-component/src/chat-view/{store,services}/` | 会话列表状态机、`$events` 客户端、选择器、活动状态 | 侧栏 / 工作空间浮层 / 数字员工页三方共用，**新代码只加在这里** |
| 壳视图 | `dasep-desktop/src/{hooks,components}/` | 只做「视图派生」（排序、分组、渲染），可 import 公共层 | `useSidebarSessions` 属此层，保持不动 |
| 模块视图 | `dasep-modules/dasep-employee/frontend/**` | 员工域视图；**不得自建 list 拉取** | `useEmployeeActivity` 现在就 `import { refreshSessionList } from '@dasep-ai/component'`，路径正确，只删调用 |
| 宿主进程 | `dasep-desktop/host/*.ts` | DSH host 插件（40+ 个插件同目录，`dev-all` 的 insert 列表也从这里读） | 属**宿主层**，不是 UI 层；数字员工后端经 `dasep-module-backend.ts` 挂同一 host |

### 目标文件图

```
dasep-component/src/chat-view/
├── store/
│   ├── dsh/sessionList.ts          ← 新增：DSH 状态机纯移植（零 dasep 概念）
│   ├── sessionListStore.ts         ← 改：只做组合/派生，不再自己拉 list
│   └── sessionListThrottle.ts      ← 删除
├── services/
│   ├── events.ts                   ← 新增：$events 单例（与 workspace/follow 共用一条 WS）
│   └── stream.ts                   ← 改：暴露模块级 WS 单例给 events 复用
dasep-desktop/src/store/sessionActivityStore.ts   ← 保持现有转发（不动）
dasep-desktop/src/hooks/useSidebarSessions.ts     ← 改：读共享快照，不再触发拉取
dasep-modules/dasep-employee/frontend/.../useEmployeeActivity.ts ← 改：删 refreshSessionList 两处
```

`dsh/sessionList.ts` **不许**出现 `dasep_session_meta` / 墓碑 / 归档 / `user_title` —— 那些全部留在 `sessionListStore.ts`（dasep 组合层）。这条边界就是「共用」与「dasep 特有」的分界。

---

## 2. list 获取机制：逐项对齐 DSH

### 2.1 要照抄的四件事（`manager.ts`）

| # | DSH 做法 | 位置 | 我们怎么落 |
|---|---|---|---|
| 1 | `refreshList()` 单飞：`if (listInflight) return listInflight` | `manager.ts:403,458` | `dsh/sessionList.ts` 里同名同义 |
| 2 | 拉取前建 `listMutations: []`，在途帧既**立即生效**又**记日志**（`recordMutation`） | `manager.ts:400-402,582-587` | 同 |
| 3 | 响应落地：`baseline = phase==='pending' ? items : mergeOrderedBaseline(established, items, id)`；再 `mutations.reduce(applyMutation, baseline)` | `manager.ts:408-420` | 同 |
| 4 | 拉取只由 `handleConnected()` 触发 | `manager.ts:737-751` | 改为由 `$events` 的 `ready` 触发（语义等价：一次连接一次基线） |

### 2.2 `applyMutation` 五条语义（照抄，不简化）

```ts
upsert:      blank = old.blank && new.blank          // 只降不升
             running/agentAvailable/formatStatus 覆盖
             cwd/parentSessionId/origin 仅在旧值缺失时补
status:      running 覆盖；blank = blank && !running
activity:    updatedAt > 旧值才写
engaged:     blank = false（本地首条发送）
remove:      （见 2.4 唯一偏离）
```

### 2.3 要删掉的自创机制（本次全部移除）

| 符号 | 位置 | 处置 |
|---|---|---|
| `sessionListFingerprint` / `reuseWindowMs` / `nextUnchangedStreak` / `shouldSkipRefresh` | `sessionListThrottle.ts` | **整文件删** |
| `lastSuccessfulAt` / `lastFingerprint` / `unchangedStreak` / `sessionListPullAgeMs` | `sessionListStore.ts` | 删（每个都只为「判断要不要再拉」而存在，DSH 用推送取代） |
| `AUX_TTL_MS` / `lastAuxAt` / `includeAux` | `sessionListStore.ts:199-206` | 删 |
| `refreshSessionList({aux, force})` 的 `force` / `inflightForce` / 在途后再来一次 | `sessionListStore.ts:330-354` | 删；写操作后的真值改为「本地 mutation 乐观 + 一次 meta 拉取」，不再补拉 list |
| `POLL_MS=3000` + `syncPolling` | `sessionActivityStore.ts` | 删 |
| 回合结束 500ms 补刷 | `Chat.tsx#refreshAfterTurn` | 删 |
| 切会话刷新 | `sessionActivityStore.ts:235` | 删（`advanceRead` 保留） |
| 员工页两处 `refreshSessionList({aux:false})` | `useEmployeeActivity.ts:53,114` | 删 |

**为什么可以全删**：DSH 里 `running` 由 `api-session/status`、`updatedAt` 由 `api-session/activity`、新增/删除由 `added`/`removed` —— 四个事件覆盖了轮询想拿的全部信息，而拉取本身只在建连时发生。我们四类补刷全是在替代缺失的推送通道。

### 2.4 唯一保留的偏离（要写清理由）

`remove`：DSH 从 summaries 里删掉（它下次 list 会重新带回来）。我们的侧栏常驻冷会话，且基线不再频繁重拉 → 直接删会让「DSH 卸载了一个会话」在界面上消失到下次手动刷新。
→ **我们的 `remove` 只置 `running=false, agentAvailable=false`，行保留**。这是 dasep 的视图差异，放在 `sessionListStore.ts` 的派生层，**不改 `dsh/sessionList.ts` 的 DSH 语义**（状态机照删，组合层保留一份 `knownCold` 集合用于渲染）。

### 2.5 触发不变量（写进注释，防回归）

```
session/list 的允许发起者只有：
  1) $events ready（首连 / 重连 / wake）
  2) 用户手动刷新 / 测试
禁止：切换会话、窗口 focus、回合结束、员工页定时器、任何组件 mount
```

`sessionMeta/list` + `listDeleted` 与 list 解耦：只在 (a) 首次建连 (b) 写操作成功后 拉，二者都不跟随 list 节奏。

---

## 3. `$events` 客户端（`component/src/chat-view/services/events.ts`）

```ts
// 复用 workspace/follow 的同一条 WS：stream.ts 提到模块级单例
open({ endpoint: '$events', payload: { args: {} }, onItem })
//  ready          → onReady()（触发基线，幂等）
//  emit           → added / removed / status / activity → recordMutation
//  waterfall      → 立即回 {kind:'next'}（见下）
//  cancel         → 忽略
```

**waterfall 义务**：owner 流收到的每一帧必须 `POST /api/$events/result`，body `{clientId, eventId, outcome:{kind:'next'}}`（`gateway/src/index.ts:693-695,708-727`）；不回 → pending 不 settle → 授权条 / `ask_user_question` 弹层永不出现。只答 `next`，不答 `result`。这是 A 案唯一会伤主流程的点，必须有单测。

`$events` 与 `workspace/follow` 必须走同一实例（`stream.ts:85 createDshStreamClient()` 已是模块级单例，确认后 `events.ts` 直接复用，不要第二份）。

---

## 4. 装配

- `config/dsh-web-pkgs.json` → `active-packages` 加 `"@deepseek-ai/dsh-api-remotes"`（`all-packages` 已有；官方 insert id `api-remotes` 已存在，`bundle/web-app/cordis.patch.yml:252`）。
- `node scripts/dev-all.js --ensure-dsh-env`；**重启 DSH**（host 插件与 insert 行不热更）。
- 校验生成档里出现 `- id: api-remotes`。
- **`$events` 的准入前提（实测新增）**：`$events` 要求 peer 是 **owner + `interactions=answer`**
  （`gateway/src/index.ts:500-504` 与 `requireInteractions`）。浏览器侧那条 peer 由
  `GET /connect?token=…&interactions=answer` 创建（vendor `browser-auth.ts:307-348` 会
  `publish(interactions)` 并下发**带 operator id 的 v2 cookie**）；只走 `/?token=…` 得到的是
  v1 浏览器 cookie（不带 id），够普通 `/api`，**开不了 `$events`**。
  故 `dasep-desktop/vite.config.ts` 的 token→cookie 交换改为**先试 `/connect?…&interactions=answer`、
  拿不到 cookie 再退回 `/`**（旧行为保留，绝不把首屏打死）。
- **同 peer 只能有一条 mux（实测）**：手工第二条 WS 会收到 `409 Conflict`
  （`stream-server.ts:486 rejectRemoteStreamUpgrade`）。这就是 `stream.ts` 必须模块级单例、
  `workspace/follow` 与 `$events` 共用同一条连接的原因 —— 多开一条会被拒。

---

## 5. B 案：基线瘦身（保留 title）

vendor 把列表块定义成**部分投影**（`manager.ts:434-437`：「A list block is partial — only the keys its source holds」），所以少给键在契约内。

| 键 | 处置 |
|---|---|
| `title` | **保留**（`buildListSnapshot` 读它落冷标题） |
| `sessionListMetadata` | **保留**（`blank` / `lastPromptAt`） |
| 其余 14 个（`tokenUsage`/`plan`/`modelSelection`/`permissions`/`inbox`/`workingDirectory`…） | 裁掉（全仓零消费，`types.ts:113-126` 仅声明） |

新 host 插件 `dasep-desktop/host/dasep-sessions.ts`（照 `dasep-workspaces.ts`：同信封、`MAX_BODY`、`CHANNEL`）：

- `sessionQuery.listSessions()` → 按 `cwd` 过滤（Windows 大小写不敏感）；不传 `cwd` 时排除 `employee-*` / `team-*` 根。
- 行字段：`sessionId / updatedAt(max(createdAt,lastPromptAt)) / cwd / blank / running / formatStatus / title? / projections{kind,values:{title,sessionListMetadata}}`。
- 结果按 `updatedAt` 倒序 + `limit`（默认 60，封顶 500）。

体积：281 行 / 198 KB → 约 20 行 / **4–10 KB**；耗时从 0.4–1.5 s 降到几十毫秒。

### 5.1 落地实测（2026-11-14，本机 281 条会话）

| | 官方 `session/list` | `dasep-sessions/list` |
|---|---|---|
| 响应体 | **205,186 B** | **4,824 B**（−97.6%） |
| 行数 | 281 | 14（其余为员工/团队会话，按 cwd 剔除） |
| 耗时 | 1,576 ms（首屏）/ 3,299 ms | 3,507 ms（进程冷启）/ ~1.9 s（热身） |

结论：**payload 是这次的主要收益（42× 缩减）**；耗时的瓶颈不在投影，而在
`sessionQuery.listSessions()` 本身仍要枚举全部持久化会话（281 条），所以耗时与官方同量级。
要再压时间得在 `sessionQuery` 层做 cwd 前置过滤（属 vendor，不做）。

落地坑（已修）：`sessionProjections.summaryKeys()` 运行期返回的是 `ReadonlySet`，**不是数组**
（`session-projection/src/index.ts:165-176` 的 `ProjectionKeySelection` 两态）；直接 `.filter()`
会 `TypeError` 并让整行投影被 `try/catch` 吞掉 —— 表现为「行回来了但 `title` 永远缺失」。
host 侧因此按 `Iterable<string>` 归一化，**不假设容器类型**。

前端接法（`services/client.ts#listSessions`）：先 `POST /api/dasep-sessions/list`，
失败（桥未装配 / 后端异常）回落官方 `session/list` —— 瘦身端点的行是官方行的子集，
回落只会更慢、不会更少数据，因此「永不比现在更差」。

---

## 6. 顺序与回滚

| 阶段 | 内容 | 重启 |
|---|---|---|
| 一（先） | 装 `api-remotes` → `events.ts` → `dsh/sessionList.ts` 移植 → `sessionListStore` 改组合层 → 删四条补刷 + 删 throttle | 是 |
| 二 | host 瘦身端点 + 前端切 `dasep-sessions/list`（`session/list` 留兜底） | 是 |
| 三（可选） | 员工 `chatSessions()` 5s → 事件驱动（已完成：挂载 / 焦点≥2s 节流 / `markActive` 未命中时补拉） | 是（模块后端重建） |

回滚：阶段一只需 `active-packages` 摘行 + `pushAvailable=false` 时回落一次性基线（保留一个版本的旧分支）。

---

## 7. 风险与验收

风险：
1. waterfall 漏答 → 审批/问询死锁（最高危，必测）。
2. 基线落地覆盖推送 → 必须 mutation 日志 + 重放（`manager.ts:419`）。
3. blank 被升回 true → 照 `blank = old && new`。
4. `remove` 误删冷会话 → 用 2.4 的保留策略。
5. 事件不回放 → `ready` 必基线（`remotes/README.zh.md:79`）。
6. 跨进程新建（CLI / 另一宿主）不 emit → 焦点回归且距上次基线 >5min 时基线一次 + 手动刷新兜底。

验收：
- [x] 瘦身端点首屏：**4,824 B / 14 行**（原 205,186 B / 281 行），实测见 §5.1。
- [x] 连切 10 个会话：列表接口 **0 次调用**（服务端计数器实测，见 §7.2）。
- [ ] 冷启动首屏耗时 ≤100 ms → **未达标**（实测 ~1.9 s，瓶颈在 `sessionQuery` 全量枚举，见 §5.1）。
- [ ] 稳态 5 分钟：`session/list` 0 次、`sessionMeta/list` 0 次。
- [ ] 后台会话跑完：只有 `$events` 帧。
- [ ] 审批条 + `ask_user_question` 正常（waterfall 义务，必测）。
- [ ] kill DSH 重连：自动 1 次基线，断线期间新建会话出现。
- [ ] 新建会话首条发送不闪「新会话」（engaged）。
- [ ] **数字员工页与主程序侧栏同一会话状态一致**（共用同一快照，无二次拉取）。

### 7.1 已完成的验证（2026-11-14）

- 代码：`dasep-component` / `dasep-desktop` / `dasep-desktop/host` 三份 tsc 全绿；`vite build` 通过；
  `tests/session-list-refresh-dedupe.test.ts` 9/9（含保序基线、在途重放、单飞、降级节流）。
- 装配：`active-packages` 增 `api-remotes` → `cordis.patch.yml:20-21` 出现 insert 行，
  `vendor/.../node_modules/@deepseek-ai/dsh-api-remotes` 已 link。
- `$events` 直连探针：`/connect?interactions=answer` → 302 + v2 cookie → WS 首帧
  `{"type":"ready","clientId":…,"host":{…}}`（**通道可用**）。
- `dasep-sessions/list` 实测：14 行 / 4,824 B，`title` + `sessionListMetadata` 齐全，无员工会话泄漏。
- 尚未做：GUI 内「连切会话 0 请求」与 waterfall（审批/问询）的端到端验证 —— 需在桌面壳里手工点一轮。

### 7.2 GUI 端到端实测（2026-11-14 23:00，桌面壳）

在宿主端点里挂了 `info('会话列表瘦身端点被调用')`（`host/dasep-sessions.ts#list`，记 `total/visible/returned/bytes`），
用它当**服务端计数器**，绕开 webview 拿不到 HAR 的问题：

| 时刻 | 触发 | total | visible | returned | bytes |
|---|---|---|---:|---:|---:|---:|
| 22:58:52 | 首屏挂载（一次基线） | 281 | 14 | 14 | 4,662 |
| 23:00:30 | 侧栏近期块（`limit=10`） | 281 | 14 | 10 | — |
| 之后连切 **10** 个会话 | 用户点击 | — | — | **0 次调用** | — |

结论：**「连切会话 0 请求」在真实应用里成立**，且列表请求从 281 行降到 14 行 / 4.6 KB。
同一时段内没有任何新的列表调用 —— 说明切会话、`setActiveSession`、回合结束补刷三条路径确实已断开。

未取得证据的部分（如实记录）：
- `$events` 的运行期就绪状态：component 侧 `log.info`（`已订阅会话事件` / `事件流已就绪`）**没有落到 app.log**
  （该前端日志管道只稳定转发 `main.tsx` 启动与少数 store；`dasep-ui.chat-view` 域的信息级日志未出现）。
  因此「推送已连上」目前只有直连探针成功（§7.1）这一间接证据，没有 运行期 log 佐证。
- waterfall（审批条 / `ask_user_question`）仍未经人工触发验证。

### 7.3 阶段三（员工页）实测：5 s 定时器已撤

`employee/chatSessions` 从 5 s 轮询改为三个事件触发（挂载 / `focus`+`visibilitychange` ≥2s 节流 /
`markActive` 未命中映射时补拉）。宿主编点 `info('员工会话映射表被读取')` 当计数器：

| 时段 | 调用次数 |
|---|---:|
| 停在数字员工页 55 s | **1**（挂载那一次） |
| 切走窗口再切回 | **+1**（共 2，间隔 87 s） |
| 旧行为同期（5 s 一拍） | 约 18–20 |

`running` / `updatedAt` 不依赖这张表（`sessionUpdatedAt(id, fallback)` 优先读 `$events` 维护的共享快照），
所以撤掉定时器不影响「正在回复中 / 未查看」的实时性；代价是「别处新建员工会话」最迟在一次焦点回归后才可见。

---

## 8. 同步更新

- `task-chat-request-audit.zh.md` §14.5/§14.6 → 「推送 + 每次连接一次基线」。
- `dsh-rpc-endpoints.md` 增 `$events` 与 `dasep-sessions/list`。
- `config.zh.md` 记 `active-packages` 增项。

---

## 9. 运行期故障：「这个会话打不开了」（骨架屏常驻）

### 9.1 现象
`/openapi-forge` 会话（`session-e416b1f7-…`）打开后永远灰条骨架 + 气泡占位，左侧其它会话正常；
DevTools Network 里 `modelCatalog / describe / get / projections / listBySession / selectModel` 长时间 pending。

### 9.2 排查（服务端全部排除）
| 探针 | 结果 |
| ---- | ---- |
| `session/follow` 快照 | `snapshot records=17 cursor=16`，81 ms 建连 |
| `$events` + `session/follow` 同 mux | 正常，两条都回 item（`ready` / `snapshot`） |
| `session/selectModel`（opencode-local/opencode/big-pickle） | `200` / 66 ms，`ok:true` |
| `session/projections`（有/无投影） | 66–931 ms 正常回包 |

补记 RPC 约定：URL `/api/<channel>/<method>` 的 body `method` 必须写 `<channel>/<method>` 全串，
只写末段会被 gateway 判 `bad-request: method "x" does not match endpoint`（本轮 `sel-probe` 因此失败过一次）。

### 9.3 根因（前端，与本次改造叠加）
1. 该会话的持久化里**没有任何 `user/message`**：三轮提问只以 `agent/inbox/spliced` 进过 inbox，
   紧接着 `removedCount:1` 移除（三轮都在把用户消息落库*之前*就 `turn/end reason=error`
   `loaded skill name must be a string` 结束了）。
2. 投影因此「有轮次、零消息行」。`session/list` 的 `blank` 位仍判该会话「有历史」（`has`）。
3. `ChatHistory.tsx` 的骨架屏卸载条件写成「`messages.length > 0` 且 `initScrolled`」——
   零消息时该条件**永不成立**，`skelMounted` 一直为 true，叠上 `renderHistory=false`，
   于是永久骨架屏。它跟服务端无关，所以换会话能开、这个会话开不了。

### 9.4 修法（已落地）
`dasep-component/src/chat-view/components/chat/ChatHistory.tsx`：
- 新增 `EMPTY_HISTORY_GRACE_MS = 800` 与 `emptyGaveUp` state：`status === 'ready'` 且 `messages.length === 0`
  时起 800 ms 宽限，超时即认「确实是空会话」（宽限用于兜住 `setStatus('ready')` 与 `flush()` 的 RAF 合帧差）。
- `renderHistory` / `skelMounted` / `skelFading` 三处判定统一改用 `stillWaitingHistory = mayHaveHistory && !emptyGaveUp`，
  零消息且宽限用尽 → 骨架屏释放、走空态。
- `npx tsc -p tsconfig.check.json --noEmit` 通过。

### 9.5 复测
重启 DSH（`Stop-Process` 18818 → dev-all 拉起，新 pid 26400）+ 页面 `Ctrl+R`：
`/openapi-forge` 打开后骨架屏约 8–10 s 内释放，不再常驻；`session/follow` 快照仍 `records=17`。

### 9.6 仍未解决
- 该会话打开偏慢（ready 约 8–10 s，其它会话 1 s 级），未定位到具体是哪一条 RPC 拖慢，
  读空会话时多等这几秒不影响正确性，但值得后续单独查。
- 该会话历史里**没有任何可显示的消息**（三轮失败发生在提问落库之前），修复 `dasep-module-skills.ts`
  后新建会话重发 `/openapi-forge` 才能真正验证模块技能链路。
---

## 10. 模块技能的工具上不了 wire（`/openapi-forge` 引用了却没工具）

### 10.1 现象
新会话（15:48:06）发 `/openapi-forge http://localhost:3000/admin/param …`，
「请求底座」只有 10 个工具：`ask_user_question, edit, present, write, glob, grep, read, read_image, skill, web_fetch`，
`openapi_*` 一个都没有。模型于是改用 provider 自带的 `opencode:bash` 乱试（15:48–15:52 一串 `opencode:bash` 审批），
3 分半后用户手工中断（`turn/end reason=aborted user`）。

### 10.2 排查
| 事实 | 证据 |
| ---- | ---- |
| 工具**注册**成功 | `openapi-forge tools: 已注册 10 个工具`（每次启动都有，pid 16432/26400/26756/29216） |
| 技能**引用**写入成功 | `dasep-meta 技能引用状态已更新 {sessionId: session-e416b1f7…, skillId: openapi-forge}` |
| 结构：只有一个 `request/header`，`tools=10, openapi=0` | 会话 zstd 解帧逐条比对 |
| light 档「摘除清单」里**明确含**那 10 个 `openapi_*` | `auto 工具档=light…{"count":56,"tools":[…,"openapi_probe_source",…,"openapi_remove_local_connector"]}` |

根因：`dasep-auto-tool-profile` 的「已激活技能豁免集」`skillKeepFor → allowedSkillTools` 只读
`assets/skill-pack.json` 的 `map`（9 个内置办公技能）。**模块技能不在 skill-pack.json 里**，
所以 `/openapi-forge` 的 `allow_tools` 永远进不了豁免集 → light 档把它们当「非核心」整批摘掉 →
注册侧 `tools.register(def, { when: skillToolWhen('openapi-forge') })` 的准入形同虚设
（visible 都没了，when 再 true 也上不了 wire）。

### 10.3 修法
`dasep-desktop/host/dasep-skill-pack-index.ts`（共享读取层，`dasep-auto-tool-profile` 的 `skillPack()` 委托它）：
- 新增 `moduleSkillTools()`：扫 `dasep-modules/<mod>/skills/<dir>/SKILL.md`，读 frontmatter
  `name` + `allow_tools`，过滤条件与 `dasep-module-skills.ts` 同口径（模块已注入 + 技能未被 `dasep.command.yml` excludes）。
- `loadSkillPack()` 把模块技能并进 `map` / `ids` / `all`（json 读不到也不再直接 return，只要任一侧有内容就产出索引）。
  这样三处同时受益：`allowedSkillTools`（light 豁免集）、`parseSkillRefFromText`（`/openapi-forge` 短名）、
  `parseInvokedPackSkillIds`（pre-step 按本轮用户消息补登技能引用，**在 applyProfile 之前**执行）。

### 10.4 验证
- frontmatter 解析实跑：`name=openapi-forge`、`allow_tools` 10 项全出。
- `npx tsc -p tsconfig.host.json --noEmit` 通过；`node --test tests/auto-tool-profile.test.ts` 36/36 pass。
- DSH 重启（pid 29216）后 `openapi-forge tools: 已注册 10 个工具` 正常。
- 端到端（发一轮看 wire）待用户在新会话里重试确认；届时 `light` 摘除清单里不应再出现 `openapi_*`。

### 10.5 顺带结论
15:48 那次模型「能用 shell」是**假象**：那是 `opencode-local` provider 自己的 `opencode:bash`，
不是 DSH 的 `pwsh`；DSH 侧工具清单仍是被 light 档裁剩的 10 个。
## 11. P0 修复：看门狗停止的可区分/可追溯 + 90 秒误触（2026-11-15 16:10）

用户明确「只修复 P0」，本节只记录这两条；P1（首字节与静默分流、429 明确提示）、P2（兜底文案带诊断字段）未做。

### 11.1 现场复核（同一份会话记录，不是推测）

解 `session-e416b1f7` 的 zstd：turn 4 从 15:48:06 起，最后一条进展帧是 **15:50:48 的 `approval/decided`**，
下一条事件就是 **15:52:22 `turn/end {"reason":{"kind":"aborted","reason":{"kind":"user"}}}`**。

- 差额 94 秒 ≈ 90 秒阈值 + 5 秒巡检粒度 → 是看门狗触发，不是用户点停止。
- 期间模型跑的全是 `opencode:bash`（15:48:16～15:50:48 六次 `approval/asked|decided`），
  这类 provider 自带工具**不产生 DSH 的 `tool/call`/`tool/result` 帧** → `pendingTools=0` → 走 90 秒档。
  最后一条被批准的命令是仓库级 `Get-ChildItem -Recurse`（扫 `E:\Project\dasep` 全量 ts/js/json），
  执行时间本就可能超过 90 秒 → **误触**。
- 落盘记录与「用户手停」**完全同形**：`turn/end` 只有 `aborted/user`，没有任何「看门狗」标记。

### 11.2 根因一：前端 warn 从来不落 host 日志（系统性盲区）

`~/.dasep/logs/<日期>/app.log` 里 `dasep-ui.chat-session` **今天 0 行**（昨天 21 行），
`idle-timeout` / `长时间无任何链路活动` 全历史 **0 条**，只能靠用户 Console 截图。

根因在 `dasep-common/src/log/default.ts`：`getDefaultLogger()` 早期实现是**立即解析**——
业务模块普遍写模块顶层 `const log = getDefaultLogger('dasep-ui.chat-session')`，这在 import 求值时就跑，
**早于** `main.tsx` 的 `initDesktopLogging()`，于是拿到 `consoleFallback` 对象并被模块永久持有；
之后即便绑定了 RPC sink，该模块的日志也永远只进 DevTools。

修法：`getDefaultLogger` 改为返回**惰性 logger**（`makeLazyLogger`），每次写日志时才解析 `root`，
`child()` 同样惰性（模块顶层 `.child()` 也不会错过绑定）。绑定前写 console，绑定后自动落盘，调用方零改动。

### 11.3 根因二：判据缺「上游仍活着」的正信号

`pendingToolsRef` 只由 DSH 的 `tool/call`/`tool/result` 维护；`PROGRESS_EVENT_TYPES` 里审批只有
`approval/policy`，`approval/asked` / `approval/decided` **不在白名单** → provider 工具运行期既不算工具、也不算进展。

修法（三档阈值 + 白名单补两帧）：

| 场景 | 判据 | 阈值 |
| --- | --- | --- |
| 纯静默（无工具、无 provider 工具） | 原样 | `TURN_IDLE_TIMEOUT_MS = 90s` |
| DSH 工具在跑（`pendingTools > 0`） | 原样 | `TURN_TOOL_IDLE_TIMEOUT_MS = 15min` |
| 本轮出现过 provider 自带工具 | 审批事件里 `toolName` 含 `:`（如 `opencode:bash`）→ `providerToolAtRef` | `TURN_PROVIDER_TOOL_IDLE_TIMEOUT_MS = 5min` |

`approval/asked`、`approval/decided` 同时并入 `PROGRESS_EVENT_TYPES`（审批是模型在推进，本就该续命）；
`providerToolAtRef` 在 `turn/end`、新一轮 `user/message`、`clearViewState` 三处归零。

### 11.4 可区分性：三条落地

1. **落盘留痕**：看门狗触发时显式走一次 `dasep/log/write` RPC（`op:"idle-timeout"`,
   `fields:{sessionId, silentMs, timeout, pendingTools, providerTool, streaming}`），
   即使 logger 时序再出问题也有落盘证据；`app.log` 可直接按 `idle-timeout` 检索。
2. **文案自带标识**：中断原因改成「…已由「静默看门狗」自动停止，非手动停止」，
   刷新/切会话回来（`abortReasonStore`）仍能看到，与 `reply-stopped` 区分开。
3. **DSH 记录层面无法改**：`session/cancel` 的 RPC 契约只有 `{ sessionId }`（`DshCancelRequest`），
   没有 reason 字段；要写进 `turn/end` 必须改 vendor 内核语义，本轮不做，故以「落盘 + 文案」替代。

### 11.5 验证

- `npx tsc -p tsconfig.check.json --noEmit`（dasep-component）exit 0。
- `npx tsc -p tsconfig.json --noEmit`（dasep-common）exit 0；`tsc -p tsconfig.json` 重建 dist（vite alias 指向 `dist/ui`）。
- 惰性 logger 实跑：先 `getDefaultLogger('dasep-ui.chat-session')` 再 `initDefaultLogger(sink)`，
  调用早绑定的 logger 两条（含 `.child()`）全部落到 sink —— 落盘条数=2。
- 未覆盖：本轮改动需**页面重载**（vite dev 读 `dasep-common/dist`），且阈值分档要等一次真实
  provider 工具长任务才能观察，暂无跑过的实例。
---

## 12. `session/projections` 拖住首屏（2026-11-15 17:0x）

### 12.1 用户口径

「`http://localhost:1420/api/session/projections` 还是一次最慢的请求，页面内容要等它返回才出来，
阻塞页面加载」。上一轮已经把它从 `ensureSessionState` 的 `inflight` 里摘掉（延迟兜底），
但现象未消 —— 说明还有一层。

### 12.2 实测（`%TEMP%\proj-multi.cjs` / `block-probe.cjs` / `cold-probe.cjs` / `serial-probe.cjs`）

同一 token，经 `/connect?token=…&interactions=answer` 取 Cookie 后直连 1420：

| 会话 | 体积 | projections 冷 | projections 热 | follow 快照冷 |
|---|---|---|---|---|
| `session-e416b1f7`（已在内存） | — | 64 ms | 16 ms | 16–70 ms |
| `session-d10729e0` | 126 KB | **2,352 ms** | 715 ms | — |
| `session-48cc84ad` | 30 KB | **3,254 ms** | 703 ms | — |
| `session-7260d921` | — | 2,320 ms | 1,646 ms | — |
| `session-a218b81b` | 145 KB | 2,436 ms | — | 1,088 ms（319 条记录） |
| `session-c266dddd` | 347 KB | 708 ms（follow 之后） | — | 2,062 ms（540 条记录） |

结论：
1. **冷态 `session/projections` 是进会话路径上最慢的那一发**（2.3–3.3 s），远慢于 follow 快照
   （0.02–2.06 s），且它返回的内容（投影基线）**follow 快照帧本来就自带**
   （`hasProjections=yes`，由 `adoptSessionProjections` 回写桶）→ 纯重复。
2. follow 快照的耗时随会话体积/记录数线性增长（145 KB→1.09 s，347 KB→2.06 s），
   而 projections 冷态基本恒定在 2.3 s 量级 —— 它花的是「把整个会话物化一次」的钱。
3. 两者同会话并发时（`serial-probe` A 组：先发 projections，60 ms 后开 follow），follow 1,088 ms、
   projections 2,436 ms，页面实际等的是这条更长的一次。

### 12.3 改法

`dasep-component/src/chat-view/store/sessionStateStore.ts`：

- `Bucket` 增 `projectionsTimer`（`destroyBucket` 里 `clearTimeout`）。
- `ensureSessionState` 里**不再发** `session/projections`（既不 `await` 也不在后台立即发），
  关键路径只剩 `sessionMeta/get` → `phase: ready`；`whenSessionStateReady`
  （工作空间 / 权限 / 模型回显 / 标题）因此立刻可读，不再跟着投影一起等 2–3 s。
- 新增 `scheduleProjectionFallback(key, sessionId, bucket)`：**5 s 后**才检查
  「窗口还有租约 && 桶里仍 `projections === null`」，条件成立才补一次投影（正常路径一次都不发）。
  取 5 s 而不是 3 s：347 KB 会话的 follow 快照自己就要 2.06 s，兜底早于快照落地就会再和
  follow 抢同一次会话物化。
- 保留 `refreshSessionProjections`（提交后回填排队项）与 `refreshQueuedFromServer`
  （桶里已有投影时零请求返回）。

### 12.4 验证

- `npx tsc -p tsconfig.check.json --noEmit`（dasep-component）exit 0。
- 探针侧证据见 12.2；**页面侧待验证**：改动需页面重载（vite dev 直读源码，HMR 一般够用，
  但保守起见 `Ctrl+R` 一次），重载后 DevTools Network 里打开一个冷会话应只剩
  `sessionMeta/get` + follow 的 mux 帧，`session/projections` 不再出现（除非 5 s 后仍无投影）。

### 12.5 仍未解决（如实记录）

- 首屏的**下限**仍是会话物化本身：347 KB / 540 条记录的 follow 快照 2.06 s。本轮只删掉了
  重复的那一发（省 0.7–3.3 s），没有降低物化成本。要再往下压需要 DSH 侧增量快照或分页快照，属于内核改动。
- `dasep-skill-pack-index.ts` 的模块技能合并、P0 两条、骨架屏 800 ms 宽限，端到端都还没在页面上复核。

---

## 13. 「api 都回来了，页面还不加载」= 页面在等 follow 快照（2026-11-16 14:45）

### 13.1 复测口径

用户口径：「速度有点慢，api 都访问完了，页面迟迟不加载」。DevTools Network（Fetch/XHR 过滤）里
`get / pending / listBySession / selectModel / projections / write` 全部 200、0.3–2.8 KB、毫秒级。

结论：**那些不是页面渲染的门**。`useChatSession` 只有在收到 `session/follow` 的**首帧 snapshot**
时才 `setStatus('ready')`，`ChatHistory` 的骨架屏由 `status === 'ready'` 决定是否淡出。
follow 走 WebSocket，不在 Fetch/XHR 分类里，所以峰值耗时在面板上看不见。

### 13.2 实测（`~/.dasep/logs/2026-11-16/app.log`，按 `已打开实时流` ↔ `follow 首帧 snapshot` 配对）

| 会话 | open → 首帧快照 |
|---|---:|
| `session-9bcb88a5`（19 条用户消息 / 675 条记录） | **13,552 ms** |
| `session-28a7b378` | **8,357 ms** |
| `session-e7eef2e2` | 6,164 / 6,164 ms |
| `session-d8eb341e` | 6,100 / 748 ms |
| `session-9a7e8e4b` | 5,128 ms |
| 同会话**第二次**打开 | 0 / 71 / 630 ms |

规律：**冷会话首开 5–13 s（要把磁盘上的会话日志回放物化），同会话二次打开几十毫秒到 0.7 s**。
DSH 刚重启后全部冷态，所以「刚启动那阵子点谁都要等」。

同一天计数：`已打开实时流` **59** 次、`follow 首帧 snapshot` **37** 次 → **22 次 open 没等到快照就被下一次切换覆盖**，
服务端为这 22 次白做物化，还和用户真正等的那一次抢磁盘。

`projections` 全天 **0** 次 → §12 的摘除确实生效，它已不在首屏路径。
`activeStreams: 3` **不是泄漏**：session/follow + workspace/follow + `$events` 共用一条 socket 的三个注册项，
`startFollow` 本来就先 close 旧流再开新的。

### 13.3 本轮改动（只做前端，P0 口径）

`dasep-component/src/chat-view/components/chat/useChatSession.ts`：

1. 新增 `SESSION_OPEN_DEBOUNCE_MS = 150`：`activeId` effect 里开流改为**防抖**，
   连续切会话只开最后一次（原来每点一下都开一条流 → 白付一次物化）。清理函数会清定时器。
2. 新增 `followedSidRef`：同一会话已有活流时 `startFollow` 直接返回
   （StrictMode 双挂载 / 无关 state 导致 effect 重跑，不再重开流 = 不再重新物化）；
   `retryOpen` 显式 `force=true`，错误态「重试打开」仍能真的重开。
3. 卸载与切会话的清理里一并复位 `openTimerRef` / `followedSidRef`。

`tsc -p tsconfig.check.json --noEmit` exit 0；只改前端，页面 `Ctrl+R` 生效，无需重启 DSH。

### 13.4 未解决（如实记录）

- **冷会话首开的 5–13 s 是服务端物化成本**，前端只能避免「白做/并行做」，不能把这个数变没。
  真要压下去要么 DSH 侧增量/分页快照，要么给会话加持久化的已物化快照缓存（内核改动）。
- 页面重载后的**第一次**点击仍然最慢（全冷态）；`projections` 已摘、`listBySession`（0.3 KB）与
  `selectModel`（0.9 KB）各被调 2–3 次属小浪费，不影响观感，暂未处理。
- 防抖带来「手停下后多等 150 ms」；若观感上仍慢，可降到 80–100 ms，但合并收益相应变小。

### 13.5 待复核

- [ ] `Ctrl+R` 后连续点 5 个会话：app.log 里 `已打开实时流` 应只剩 1 条（防抖生效）。
- [ ] 同一会话重复打开（切走再切回）一次只开 1 条流。
- [ ] 错误态「重试打开」仍能重开（force 分支）。
