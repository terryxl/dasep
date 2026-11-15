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
