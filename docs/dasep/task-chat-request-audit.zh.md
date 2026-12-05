# 主程序「任务对话」点击的请求链路审计

> 样本：`C:\Users\Administrator\Desktop\localhost.har`（2.66 MB，Chrome 157 / WebInspector 导出）
> 站点：`http://localhost:1420`（Vite dev + host 桥，纯浏览器模式）
> 抓包窗口：`04:00:24.136` → `04:02:26.31`，共 **122 秒**、**41 个请求**
> 页面：**只有 1 个 page 条目、无导航/无重载**（`log.pages` 仅 `page_3`，41 条全属同一 pageRef）
> 结论所用源码：`dasep-component/src/chat-view/store/sessionListStore.ts`、
> `sessionActivityStore.ts`、`dasep-desktop/src/App.tsx`、`hooks/useSidebarSessions.ts`、
> `pages/Chat.tsx`、`store/cloudLinkStore.ts`、`dasep-employee/frontend/lib/pending-watch.ts`

---

## 0. 一句话结论

**41 个请求里，真正带来新信息的只有 12 个左右；其余 29 个是「同一份没变的数据被重复搬运」。**

- `session/list` 被拉了 **9 次**，每次响应 **198,181 B**，**9 次响应体字节级完全相同**（sha1 去 rpcId 后同一哈希 `8b5cad48`）。
 合计 **1.79 MB / 6.9 秒服务端耗时**，占整个抓包响应体的 **约 90.7%**。
- `dasep-meta/sessionMeta/list` 同样 **9 次 × 19,750 B，9 次完全相同**；`dasep-session/listDeleted` **9 次 × 113 B，全为 `{ids:[]}`**。
- 这三个接口是**固定三件套**，一起被触发 9 次。它们的数据只在「置顶 / 改名 / 删除」时才会变，而这 122 秒里一个都没变。
- 冷启动时 `dasep-employee/employee/sessionIds` 被**并发打了 2 次**（间隔 3 ms，响应相同）。
- 启动期 `dasep-config/get` 与 `dasep/log/level` 打的是同一个宿主、同一份配置，可以合成一次。

一句话的修法：**给「元数据/墓碑」加真正的 TTL 门禁（而不是只对 `aux:false` 生效），再把 `session/list` 瘦身 + 做版本/条件请求。**

---

## 1. 抓包整体画像

### 1.1 通信协议：所有业务请求都是同一个 RPC 信封

除两个静态 JSON 外，全部是 `POST /api/<channel>[/<ns>]/<method>`，请求体统一：

```json
{"type":"client-request","rpcId":"<uuid>","method":"<channel>/<method>","payload":{"args":{}}}
```

响应体统一：

```json
{"type":"server-response","rpcId":"<同上>","result":{"ok":true,"value":...}}
```

`rpcId` 只用于请求-响应配对；**去掉 rpcId 后 9 次 `session/list` 完全一致**，这是「数据没变、纯重复拉取」最硬的证据。

### 1.2 请求分布（按 URL 聚合）

| 接口 | 次数 | 单次响应 | 合计 | 内容是否变化 | 性质 |
|---|---:|---:|---:|---|---|
| `session/list` | 9 | 198,181 B | 1.79 MB | **9 次全同** | 主列表，重复拉 |
| `dasep-meta/sessionMeta/list` | 9 | 19,750 B | 178 KB | **9 次全同** | 元数据，重复拉 |
| `dasep-session/listDeleted` | 9 | 113 B | 1 KB | **9 次全同**（空） | 墓碑，重复拉 |
| `dasep-employee/employee/taskPendingSummary` | 3 | 163 B | 0.5 KB | 同 | 60s 轮询 |
| `dasep-cloud/status` | 3 | 207 B | 0.6 KB | 仅 `at`/`ageMs` 变 | 60s 轮询 |
| `dasep-employee/employee/sessionIds` | 2 | 292 B | 0.6 KB | **2 次全同** | 冷启动并发重复 |
| `dasep-config/get` | 1 | 2,602 B | — | — | 启动配置 |
| `dasep/log/level` | 1 | 119 B | — | — | 启动配置 |
| `frontend-config.json` | 1 | 222 B | — | — | 静态装配清单 |
| `frontend-modules.json` | 1 | 383 B | — | — | 静态装配清单 |
| `dasep-workspaces/list` | 1 | 1,138 B | — | — | 工作空间注册表 |
| `dasep/log/write` | 1 | 126 B | — | — | 启动日志 |

> 「单次响应」取 HAR `content.size`（未压缩体）；`sessionMeta/list` 的 JSON 正文为 19,750 B，`Content-Length` 19,898 B。

### 1.3 时间线（相对首个请求的偏移，秒）

```
+0.000  dasep-config/get            ← L0 启动装配开始
+0.007  dasep/log/level
+0.076  frontend-config.json        ← 静态
+0.077  frontend-modules.json       ← 静态：声明 2 个业务模块 bundle
+0.265  employee/taskPendingSummary ← 角标首次
+0.298  dasep-cloud/status          ← 云链接首次
+0.301  sessionMeta/list   ┐
+0.302  listDeleted        ├ 第 1 组「三件套」（挂载 useSessionList）
+0.327  session/list       ┘ 546 ms
+0.303  employee/sessionIds  ← 第 1 次
+0.306  employee/sessionIds  ← 第 2 次（并发重复）
+0.311  dasep-workspaces/list
+0.416  dasep/log/write「界面主程序启动」
+1.332  sessionMeta/list + listDeleted  ┐ 第 2 组（setActiveSession → 全量刷新）
+1.995  session/list  (413 ms)          ┘ 与第 1 组几乎重复
+17.684 三件套（第 3 组，1.50 s）
+42.735 三件套（第 4 组，0.43 s）
+55.173 三件套（第 5 组，0.43 s）
+57.678 三件套（第 6 组，0.41 s）
+59.856 三件套（第 7 组，0.50 s）
+60.288 taskPendingSummary（第 2 拍）
+60.307 dasep-cloud/status（第 2 拍）
+60.608 三件套（第 8 组，1.31 s）
+105.648 三件套（第 9 组，1.32 s）
+120.273 taskPendingSummary（第 3 拍）
+120.300 dasep-cloud/status（第 3 拍）
```

从此图可以直接读出三层节奏：

1. **启动期（0–2s）**：装配配置 → 模块 → 侧栏首屏数据 → 启动日志；其中第 1、2 组三件套在 1.7 秒内把同一份 198 KB 拉了**两遍**。
2. **事件驱动期（17–106s）**：第 3–9 组三件套。**每组都是同一份字节级相同的数据**，两次间隔从 25 s、13 s、2.5 s、2.2 s、0.75 s 到 45 s 不等——这种不等间隔是「用户操作/窗口事件」的典型指纹，不是定时器（定时器会是等间隔）。
3. **轮询期**：`taskPendingSummary` 与 `dasep-cloud/status` 严格 60 秒一拍（+0.27 / +60.29 / +120.27），且与三件套**互不同步**，各自独立。

---

## 2. 逐接口：业务含义、逻辑位置、触发点

### L0 启动装配层

| 接口 | 业务作用 | 服务端/数据源 | 触发代码 | 逻辑解释 |
|---|---|---|---|---|
| `dasep-config/get` | 取整个壳的配置快照：默认工作空间、模型链、`taskGate`、默认权限、`followupMode`、长期记忆开关、员工模块设置等 | `host/dasep-config.ts` → `config.yml` | 启动时 `createRpcClient().getDesktopConfig()`（带 `CONFIG_CACHE_TTL_MS` 缓存） | 所有后续行为（默认工作目录、审批模式、是否注入偏好）都读这份；一次拿全，避免散点读文件 |
| `dasep/log/level` | 当前生效的日志级别 | `dasep/log/level` → `FileLogStore`（与 `config/app.json` 同一份） | 启动时 | 前端只按该级别落盘，避免把 debug 洪水写进 `~/.dasep/logs` |
| `frontend-config.json` | 前端裁剪清单：`excludes`（隐藏 `setting-*`、`top-task-center` 等菜单）、`commandsExcludes`、`startPage` | 静态文件 | `App.tsx#useEffect` → `getFrontendConfig()` | 决定侧栏显示哪些入口、启动落在哪一页；失败则回落首页 |
| `frontend-modules.json` | 业务模块装配清单：`dasep.employee`、`dasep.business` 的 `entry`/`css` 绝对路径 | 静态文件 | `App.tsx` → `loadModuleBundles()` → `createApp(bundles)` | 壳本体 + 插件式模块（员工/业务）分离；装配完成前显示启动屏，失败也放行壳 |
| `dasep-workspaces/list` | 已登记的工作空间注册表：`workspaceId`/`path`/`title`/`sessionIds` | `dasep-workspaces` 桥 | 侧栏工作空间卡片挂载（`useWorkspace`） | 会话列表按 `canonical(cwd)` 归组时，用这份表判断「这个 cwd 属于哪个已登记工作空间」，不匹配则归到默认空间 |
| `dasep/log/write` | 前端日志落盘（批量/节流） | 同 L0，落 `~/.dasep/logs` | `main.tsx#bootstrap` 记「界面主程序启动」 | 只落一条启动事件，量可忽略 |

### L1 侧栏会话列表层（核心，也是最贵的一层）

| 接口 | 业务作用 | 服务端/数据源 | 返回内容 |
|---|---|---|---|
| `session/list` | DSH 主进程的**全量会话注册表**（不只是「列表」） | `/:api/session/list` → DSH 会话 corpus | **281 条**会话，每条约 784 B：`sessionId`/`updatedAt`/`running`/`blank`/`cwd`/`formatStatus` + **完整 `projections`**（16 个投影：tokenUsage、plan、modelSelection、permissions、inbox、workingDirectory…）。`projections` 占 **60.8%** 体积 |
| `dasep-meta/sessionMeta/list` | `dasep.db` 里 `dasep_session_meta` 的**全部行**：`pinned`/`user_title`/`workspace` 标签/`version` | `host/dasep-meta.ts` → SQLite | 66 行，19.7 KB（含长标题与 workspace JSON） |
| `dasep-session/listDeleted` | 真删除会话的**全局墓碑**（`<dasep home>/session-tombstones.json`） | `host/dasep-session-delete.ts` | 本次为 `{ids:[]}` |
| `dasep-employee/employee/sessionIds` | 「员工↔DSH 会话」映射的全部 sessionId，用于把数字员工的单聊/任务会话**从主程序侧栏剔除** | `dasep-modules/dasep-employee/backend` → `dasep_employee_session` | 本次 4 个 id |

**三者为什么必须一起（业务上的耦合关系）：**

- `session/list` 给「有哪些会话 + 谁在跑 + 标题为空时的兜底」；
- `sessionMeta/list` 补「用户起的标题 / 置顶顺序 / 对话级工作空间标签」——DSH 不存这些，是 dasep 侧 SQLite；
- `listDeleted` 补「DSH 没有删除 API 造成的僵尸」——真删是删磁盘文件，但 DSH 内存里的活会话对象在**进程重启前**仍会被 `session/list` 返回，只能靠墓碑过滤（`isTombstoned`）；
- 再加一层**业务隔离**：DSH 列表里的员工会话，前端用 `sessionIds` 集合 + `cwd` 正则（`/workspaces/employee-|team-/`）双重剔除，因为这批会话的归属权在 `dasep.db`，不该出现在「新建任务」列表。

**触发点（源码列举）：**

| 触发 | 代码 | 是否全量（带 aux） |
|---|---|---|
| 首次挂载 | `useSessionList()` → `refreshSessionList()` | 全量 |
| 窗口 `focus` / `visibilitychange` | 同上 | 全量 |
| 当前会话变化 | `App.tsx` → `setActiveSession(session)` → `sessionActivityStore` → `refreshSessionList()` | 全量 |
| 新建 / fork 会话成功 | `useChatSession#createNewSession` | 全量 |
| 首条提问自动命名后 | `useChatSession#submit` → `autoTitleFromFirstQuestion().then(refreshSessionList)` | 全量 |
| 改名 / 删除 / 撤销归档 / 归档后恢复 | `useSidebarSessions`、`WorkspaceExplorer`、`SessionTitleBar` | 全量 |
| 一轮回合结束（500ms 后） | `Chat.tsx#refreshAfterTurn` | `aux:false`（只 `session/list`） |
| 后台会话运行中 3s 轮询 | `sessionActivityStore#POLL_MS=3000` | `aux:false` |
| 员工页当前会话切换 | `useEmployeeActivity` | `aux:false` |

> 抓包里**没有出现**「单独一次 `session/list`」的轮询形态（3s 等间隔），说明这 122 秒内没有后台会话在跑——所有 9 次都是**事件驱动**的。

### L2 状态位 / 角标层

| 接口 | 业务作用 | 数据源 | 节奏 | 说明 |
|---|---|---|---|---|
| `dasep-employee/employee/taskPendingSummary` | 把四类「等人点头」的待办合成一条：`dispatch`（派发）/`ask`（求助）/`approval`（授权）/`review`（验收）+ `notify` 开关 | 员工模块后端 | **60s**（`pending-watch.ts#INTERVAL_MS`，且 `inFlight` 防堆叠、`degraded` 轮不建基线） | 挂在模块 `activate` 上，与用户当前在哪页无关；**只在待办增加时提醒**（减少静默、持平静默） |
| `dasep-cloud/status` | 「已连云/未连云」胶囊的只读快照，桥侧已做 30s TTL 保鲜，过期即返回 `disconnected` | `host/dasep-cloud.ts` ← `cloud-link.json` 公告板 | **60s** + 窗口 focus 补一拍；**无订阅者即停表** | `state` 是唯一判据；`at`/`ageMs` 每拍都变，故不计入 `same()` 比较 |

### L3 会话状态位怎么来的（不发新接口）

「转圈（running）/绿点（unread）/正常时间」三态**完全由 `session/list` 的 `running` + 本地已读水位（localStorage `dasep.session-last-read`）推导**，不额外请求。轮询也只在「存在非当前会话正在运行」时才开表。设计上是克制的——问题在于「上层每切一次会话都顺手拉了一次全量」。

---

## 3. 一次点击到底串了哪几条链

把上面的触发点按因果排开，一次「点主程序 任务对话」的完整链路是：

```
点击侧栏「任务对话」
 └─ App.openChat(sessionId)                      // App.tsx:135
     ├─ setPage('chat') + setSession(sessionId)
     ├─ useEffect[page] → log.debug（仅前端日志，不落盘到 HAR）
     └─ useEffect[session] → setActiveSession(session)   // App.tsx:99
         └─ sessionActivityStore.setActiveSession
             ├─ advanceRead()：把该会话已读水位推到最新（绿点消失）
             ├─ syncPolling()：若存在后台 running 会话则开 3s 表
             └─ refreshSessionList()  ← ★ 全量：meta + 墓碑 + 281 条会话
 └─ Chat 页挂载
     ├─ useSessionList（已有 started，首次才拉）
     ├─ useChatSession#follow 打开会话流
     └─ 500ms 后 refreshAfterTurn → refreshSessionList({aux:false})  ← 只 session/list
     └─ 首条提问时 autoTitle → refreshSessionList() ← 又一次全量
```

**HAR 实测的 9 组三件套，对应的是这条链里的 `setActiveSession`（以及新建/命名）分支被反复触发**：第 3–9 组间隔不规则（25s/13s/2.5s/2.2s/0.75s/45s），正是「切会话 / 开新会话 / 窗口事件」的间歇性特征。

**关键在于：`refreshSessionList()` 默认 `aux = true`，而 `includeAux || now - lastAuxAt > AUX_TTL_MS` 这个条件让 `includeAux=true` 直接短路掉 5 分钟 TTL。** 也就是说，源码注释里写的设计意图（「高频路径不陪跑元数据，交给 `AUX_TTL_MS` 兜底」）**只对 `aux:false` 的调用者成立**，对 `setActiveSession`/focus/mount 这条最频繁的路径完全失效：

```ts
// sessionListStore.ts:178
if (includeAux || now - lastAuxAt > AUX_TTL_MS) { ...拉 meta + 墓碑... }
```

---

## 4. 哪些是多余的（按可省额度排序）

### 4.1 完全多余：数据没变，纯重复搬运

| # | 现象 | 证据 | 浪费 |
|---|---|---|---|
| R1 | **9 次「元数据 + 墓碑」陪跑** | 9 次 `sessionMeta/list` 响应 sha1 全同 `0881f1d2`；9 次 `listDeleted` 全同 `a72e241c`（空集） | 178 KB + 9 次往返；数据只在置顶/改名/删除时变，本次一个都没变 |
| R2 | **9 次全量 `session/list`，内容完全相同** | 9 次响应 sha1 全同 `8b5cad48`，均 198,181 B | **1.79 MB / 6.9 s 服务端耗时**，占抓包 90.7% |
| R3 | **冷启动 `sessionIds` 并发打两次** | +0.303 / +0.306，间隔 3 ms，响应同 `ecdab640` | 1 次往返。原因：`fetchEmployeeSessionIds()` 只做「10s 时间戳缓存」，**没有 in-flight Promise 去重**；`AiSidebarPinned` 与 `AiSidebarWorkspaces` 各挂一个 `useSidebarSessions`，同一 tick 内先后调用，缓存还没写就被第二个读到 null |
| R4 | **启动 1.7s 内两次全量刷新** | 第 1 组（+0.30，mount）与第 2 组（+1.33，`setActiveSession`） | 约 218 KB + 1 次额外往返。`inflight` 去重只在「并发重叠」时有效，第 1 组已完成，第 2 组必然重新打 |

### 4.2 可合并 / 可省：启动期一次性开销

| # | 现象 | 说明 | 可省 |
|---|---|---|---|
| R5 | `dasep-config/get` + `dasep/log/level` 两个请求打同一份宿主配置 | 都是启动期只读、都来自 `config/app.json`/`config.yml` | 1 次往返（约 70 ms 的启动关键路径） |
| R6 | `frontend-config.json` + `frontend-modules.json` 两个静态 GET | 都是构建期可确定的清单 | 合并成 1 个，或直接内联进 `index.html`；省 2 个请求 |
| R7 | `dasep-workspaces/list` 只在启动拉一次 | 若工作空间在别处新增（另一入口/另一进程），侧栏要等下次刷新才看到 | 不是多余，但**建议**并进 L1 的聚合接口，避免归组时用到过期注册表 |

### 4.3 必要但可优化：不是多余，是「贵」

| # | 问题 | 量化 | 建议 |
|---|---|---|---|
| R8 | `session/list` 单次 198 KB / 0.4–1.5 s，其中 **60.8% 是 `projections`** | 281 条 × 784 B；16 个投影里 `workingDirectory`(93B)、`tokenUsage`(90B)、`modelSelection`(64B) 侧栏根本不用 | 列表只返回 `sessionId/updatedAt/running/blank/cwd/formatStatus` + 标题；`projections` 改成「打开会话时按单会话取」。**预估 198 KB → ~78 KB（-61%）**，服务端序列化耗时同步下降 |
| R9 | 一次返回 **281 条**，且**包含前端一定会剔除的员工会话**（靠 `sessionIds` + cwd 正则在前端过滤） | 服务端本可按 `cwd`/`owner` 过滤，或只返回最近 N 条 + 分页 | 服务端过滤/分页，前端不再「拿全量再丢掉一部分」 |
| R10 | 无版本/条件请求：数据一字未变也要全量重传 | 9 次 sha1 相同即为证 | 加 `If-None-Match`/`asOfVersion`（每会话已有 `version`、`projections.asOfSeq`），无变化返回 304 或空 delta |
| R11 | `taskPendingSummary` 60s 轮询（163 B） | 122 秒 3 拍 | 量极小、`inFlight` + `degraded` 处理已很克制，**不建议动**；真要省可让后端在 SLA tick 后推 SSE |
| R12 | `dasep-cloud/status` 60s 轮询（207 B） | 122 秒 3 拍，且每拍 `at/ageMs` 必变 | 同上，量可忽略。**唯一可挑的**是它与 `taskPendingSummary` 各自 60s、不同步，可考虑共用一条「轻量状态通道」 |

### 4.4 完全必要，不要动

- `dasep-config/get`（唯一一份权威配置，且客户端已有 TTL 缓存）
- `frontend-modules.json`（模块装配的真源，失败要能降级）
- 首次 `session/list` / `sessionMeta/list` / `listDeleted`（侧栏首屏必须）
- 首次 `dasep-employee/employee/sessionIds`（员工会话隔离必须）
- `dasep/log/write` 启动事件（1 条，可忽略）
- `session/list` 在「回合结束 500ms 后」和「后台会话运行时 3s」的补刷——这两条已经正确用了 `aux:false`

---

## 5. 建议的修改优先级与预期收益

| 优先级 | 改动 | 落点 | 预期 |
|---|---|---|---|
| **P0** | aux 段加真正的门禁：`refreshSessionList` 内部对 `meta+墓碑` 也套 TTL（或新增 `auxMaxAgeMs`，事件路径传 `aux:false`，只有置顶/改名/删除/撤销后才显式 `aux:true`） | `sessionListStore.ts:178` | 9 次 → 1 次；省 178 KB + 16 次往返/2min |
| **P0** | `session/list` 响应瘦身：列表态不返回 `projections`；单会话打开时再取 | DSH `session/list` 投影层 / 前端类型 | 198 KB → ~78 KB（-61%），耗时同降 |
| **P1** | `fetchEmployeeSessionIds` 增加 in-flight Promise 去重（不只时间戳缓存） | `hooks/useSidebarSessions.ts:145` | 冷启动省 1 次；并发入口再多也不会放大 |
| **P1** | `refreshSessionList` 增加 200–300 ms 尾部合并窗口（现有 `inflight` 只能合并「重叠」的调用） | `sessionListStore.ts:284` | 装配期 2 次 → 1 次，省约 218 KB |
| **P2** | 服务端按 `cwd`/owner 过滤 + 分页 / 最近 N 条 | DSH 侧 | 281 → 实际可见数；前端不再做「拉全量再丢」 |
| **P2** | 版本/条件请求（304 或 delta） | 前后端契约 | 无变化时几乎零体积 |
| **P3** | 启动配置合并：`log/level` 进 `config/get`；两个静态清单合并/内联 | `dasep-config` 桥、`index.html` | 省 2–3 个启动请求、约 70–100 ms |
| **P3** | 云链接 / 待办角标改 SSE 推送（或合成一条轻量通道） | `host/dasep-cloud.ts`、员工后端 | 省低频轮询；收益小，可延后 |

**如果只做一件事**：P0 第一条。它不需要改任何后端契约，只改 `sessionListStore` 里一个条件，就能把「每切一次会话白拉 198 KB」变成「只在真变化时拉」。

---

## 6. 复现与验收口径

1. **复现**：Chrome DevTools → Network（勾选 Preserve log）→ 点一次侧栏「任务对话」→ 导出 HAR（Export HAR）。
2. **判定冗余**：按 URL 聚合并去掉 `rpcId` 后比哈希；同一 URL 多次响应哈希相同 = 该次请求没有带回新信息。
3. **验收指标**（改完应看到）：
 - 一次点击的请求数：**41 → 约 12**（122 秒窗口内含 2 拍轮询）；
 - `session/list` 次数：**9 → ≤2**，单次体积 **≤80 KB**；
 - `sessionMeta/list` / `listDeleted` 次数：**9 → ≤1**；
 - 首屏到侧栏可交互：取决于 `session/list` 耗时（当前 0.4–1.5 s），应同步下降。

---

## 7. 附：口径与假设（避免误读）

- 抓包是 **纯浏览器 dev（`localhost:1420`）**，不是 Tauri 壳；WebView2 下的 `Origin`/缓存行为可能略有差异，但**请求集合与触发链路一致**。
- 抓包里 **没有** `/api/dasep-*/...` 之外的第三方请求，也没有 SSE 帧（`workspace/follow` 是 `fetch` 流，WebInspector 未计入 41 条），所以「归档集合」的变化不体现在本 HAR 里。
- 「9 组三件套对应 9 次切会话」是**由间隔的不规则性与源码触发点推断**（HAR 不含 DOM 事件）。确定的是：9 次响应全部相同 ⇒ 这 9 次里**没有任何一次是因为数据变了**。
- `dasep-cloud/status` 响应每次哈希不同的原因是 `at`（时间戳）与 `ageMs`（快照年龄）在变，**不是**状态在变；`state` 三次都是 `disconnected`。

---

## 8. 增补：第二份样本 —— 点开「任务对话」瞬间的打开链路

### 8.1 两份样本是同一页面的两个相位，不是互相矛盾

| | 样本 A（本文 §1–§7） | 样本 B（本次增补） |
|---|---|---|
| 载体 | `localhost.har`，41 条，122 秒 | DevTools 截图，约 22 条，点击瞬间 |
| 相位 | **停留期**：挂载 → 窗口事件 → 60s 轮询 | **打开期**：点开某个已存在的任务对话 |
| 证据强度 | 完整 URL、`content.size`、`rpcId` 去哈希比对 | 只有 URL 末段，人工读数，**未做字节级哈希** |
| 覆盖 | 会话列表三件套、启动装配、60s 心跳 | 会话级读写：`get` / `selectModel` / `setModel` / `projections` / `listBySession` |

A 的 41 条按 URL 聚合正好凑齐（9×3 三件套 + 3 + 3 + 2 + 6 个一次性），**没有出现** `sessionMeta/get`、`selectModel`、`setModel`、`projections`、`messageMeta/listBySession`。原因不是这些请求不存在，而是：该录制窗口没有发生「打开/切换会话」动作（§7 已说明 HAR 不含 DOM 事件），且部分轮询 store 是「有订阅者才开表」（见 §10）。**§3 画的是「点一次」的因果链，但 A 只录到了其中的列表刷新分支；会话级读写要由 B 补齐。**

### 8.2 样本 B 逐接口（截图名 → 端点 → 触发代码）

| 截图名 | 完整端点 | 次数 | 业务作用 / 触发代码 | 判定 |
|---|---|---:|---|---|
| `get` | `dasep-meta/sessionMeta/get` | **4** | 读当前会话的元数据行。4 个 hook 各读一次：`ModelPicker.tsx:178`（模型回显）、`useSessionChatMode.ts:67`（任务/对话模式）、`useSessionPermission.ts:278`（权限默认值）、`useWorkspace.ts:557` → `shellWorkspaceHost.ts:20`（对话级工作空间） | **3 条多余**：同一 `sessionId` 的同一行 |
| `listBySession` | `dasep-meta/messageMeta/listBySession` | 1 | 该会话的消息元数据（收藏/投票/标签），`client.ts:1241`；`ChatHistory.tsx:1406` 由父级整批下发，组件内无在途请求 | 必要，保留 |
| `selectModel` | `session/selectModel` | **2** | 把模型选择装到 DSH 会话。两条独立链路：`useChatSession.ts:1993 syncModelToSession`（会话就绪补同步，`:2055` 调用）、`useModelCatalog.ts:312 select`（用户主动切模型） | **1 条多余，且是写请求** |
| `setModel` | `dasep-meta/sessionMeta/setModel` | **2** | 紧随每次 `selectModel` 落库 `dasep_session_meta.model`：`client.setSessionModel` 于 `useChatSession.ts:2006` / `useModelCatalog.ts:320` | **1 条多余，且是写请求** |
| `projections` | `session/projections` | **2** | 会话投影基线：`useSessionPermission.ts:315`（读会话沙箱档）、`useChatSession.ts:2679`（`refreshQueuedFromServer` 的 inbox 排队基线） | **1 条多余**：同一份投影读两遍 |
| `list` / `listDeleted` | 三件套中的两条 | 各 2 | 切页重挂 + `setActiveSession` 触发，见 §3 / §4.1 R4 | 见 §4.1 |
| `status` | `dasep-cloud/status` | 2 | 见 §2 L2，60s 一拍 + focus 补拍 | 必要（低频） |
| `pending` | `dasep/approval/pending`、`dasep/user-question/pending` | 2–3 | 见 §10 常驻轮询 | 空轮询可优化 |

> `selectModel` / `setModel` 的成对重复值得单独标红：源码注释（`useChatSession.ts:1990-1993`）说明 `syncModelToSession` 是为「选模型时会话还没建、`selectModel` 漏同步」补的兜底，`useModelCatalog#select` 是正路；**打开一个已存在的会话时两条都会跑**，于是同一份模型被写了两遍。读重复只是浪费带宽，写重复还可能带来「后写覆盖先写」的时序隐患。

---

## 9. 增补：重复的结构性根因（跨两份样本）

§3 从**因果链**解释了「为什么会有 9 组三件套」；这里补的是更底层的一层 —— **为什么几乎每个请求都成双、成四**。这是 A、B 两份样本共有的模式。

### 9.1 多消费者各自「挂载即拉」

`useSessionList()` 有 **4 个消费者**：`TaskCenterPanel.tsx:278`、`WorkspaceExplorer.tsx:101`、`useSidebarSessions.ts:213`、`SessionTitleBar.tsx:32`。每个消费者的 `useEffect` 都注册一对监听（`sessionListStore.ts:397-405`）：

```ts
const onVisible = () => {
  if (typeof document === "undefined" || !document.hidden) void refreshSessionList();
};
window.addEventListener("focus", onVisible);
document.addEventListener("visibilitychange", onVisible);
```

模块级 `started` 只挡住「首次拉取」（`:393-395`），**不保护 `onVisible`** ⇒ 一次窗口 focus 理论上触发 4 次 `refreshSessionList()`。`refreshSessionList` 的 `inflight` 单飞（`:284-293`）只能合并**时间上重叠**的调用；A 样本里 9 组三件套分散在 17s / 42s / 55s / 57s / 59s / 60s / 105s，每轮都能成功发起新一轮。切菜单时 App 条件渲染让这一组 hook **整批重挂**，于是 B 样本里 `list` / `listDeleted` / `status` 又成对出现。

### 9.2 实例级缓存拦不住多 hook

`createRpcClient()` **每次调用都新建实例**，任何挂在实例上的缓存都会被绕开。全项目只有 `dasep-config/get` 做了**模块级 TTL + 并发单飞 + 写后作废**（`services/client.ts:1115-1128`，`CONFIG_CACHE_TTL_MS = 30_000`），注释原文：

> 「config 桥的消费者全是『挂载时读一次』的 hook …… `createRpcClient()` 每次调用都新建实例，实例级缓存拦不住『同一次页面挂载里 N 个 hook 各打一发』…… `dasep-config/get` 曾实测一次点击连发 6 条。」

其余只读端点没有同等保护，于是：

- `sessionMeta/get` 的 4 个调用方 ⇒ 同一 `sessionId` 同一行读 4 次（§8.2）；
- `fetchEmployeeSessionIds()` 只有 10s **时间戳**缓存、无 in-flight Promise（`useSidebarSessions.ts:143-158`）⇒ 两个侧栏消费者同一 tick 并发穿透，冷启动打 2 次（§4.1 R3）。

**这两处是同一个修法**：照抄 `config/get` 的模块级 TTL + 单飞。

### 9.3 会话打开链路天然双份

| 重复 | 两条链路 | 性质 |
|---|---|---|
| `selectModel` ×2 / `setModel` ×2 | `syncModelToSession`（兜底补同步） vs `useModelCatalog#select`（正路） | **写** |
| `projections` ×2 | `useSessionPermission#refresh`（沙箱档） vs `refreshQueuedFromServer`（inbox 基线） | 读 |
| `sessionMeta/get` ×4 | 4 个 hook 各读一次 | 读 |

### 9.4 明确排除：不是 React StrictMode

`main.tsx:61-64` 有明确记录 —— **2026-11-03 已移除 StrictMode**，注释里的浏览器探针数据：「新建任务 6→3、市场 10→5、数字员工 19→10」。因此截图里的成对出现**不是 effect 双跑**，而是组件多实例（§9.1）+ 重复链路（§9.3）。这条排除很重要：否则修复方向会被误判成「去掉 StrictMode」或「给 effect 补 cleanup」，而真实修法是共享缓存与链路归一。

---

## 10. 增补：常驻轮询全貌（补 §2 L2 / §4.3）

§2 L2 只列了两条 60s 心跳；实际上打开聊天页后还有两条**高频空轮询**，以及一组已收敛的历史轮询。

| 接口 | 周期 | 开表条件 / 落点 | 出现在哪份样本 | 结论 |
|---|---|---|---|---|
| `dasep-employee/employee/taskPendingSummary` | 60s | 模块 `activate` 常驻，`inFlight` + `degraded` 防堆叠 | A（3 拍） | §4.3 R11：量极小，**不建议动** |
| `dasep-cloud/status` | 60s + focus 补一拍 | 有订阅者才开表 | A（3 拍）、B | §4.3 R12：207 B，可忽略 |
| `dasep/approval/pending` | **活跃 800ms / 空闲 4s** | `PermissionAskBar.tsx:75,84,243`，聊天页挂载即轮询 | B（A 未录到） | **空列表仍轮询，纯空转** |
| `dasep/user-question/pending` | **活跃 800ms / 空闲 4s** | `userQuestionStore.ts:56,58,151`，**全局单实例**；`:99` 已做「同批 pending 不换 snapshot」去重（只省重渲染，不省请求） | B（A 未录到） | 同上 |
| `dasep-task/list` + `approval/pending` + `approval/ticket-list` | 3s | `taskCenterStore#syncPolling`，**有订阅者才开** | **A 未出现** | **已收敛的正面案例**：`Topbar.tsx:95-105` 把订阅收进 `TaskCenterEntry`，`SHOW_TASK_CENTER=false` 时不挂载 ⇒ 无订阅者 ⇒ 轮询自动停。可作为 §9.1 多消费者治理的参照样板 |

两条 4s 空轮询在 122 秒停留窗口里理论上各约 **30 拍**（合计 ~60 条请求）。HAR 未录到，是因为录制相位没进入聊天页 / 对应 store 无订阅者 —— 这正好印证「有订阅者才开表」的设计已生效。

> **注意维度差异**：§4 算的是**体积浪费**（1.79 MB，来自 198 KB 全量列表），本节算的是**条数浪费**（4s 空轮询）。两者互相独立，收敛时不能只盯其中一个。

---

## 11. 增补：优先级与验收口径（对应 §5 / §6）

### 11.1 追加的改动项

| 优先级 | 改动 | 落点 | 预期 | 对应 |
|---|---|---|---|---|
| **P0′** | `sessionMeta/get` 照抄 `dasep-config/get` 的模块级 TTL + 并发单飞（`setSessionModel` 成功后作废） | `services/client.ts` | 截图 `get` 4 → 1 | §9.2 |
| **P0′** | 模型同步链路归一：`syncModelToSession` 与 `useModelCatalog#select` 合并，或对同一 `(sessionId, model)` 做写去重 | `useChatSession.ts:1993`、`useModelCatalog.ts:312` | `selectModel` / `setModel` 各 2 → 1（**写**） | §9.3 |
| **P1′** | `onVisible` 监听收敛到模块级单实例（4 消费者 → 1 对监听），事件路径传 `aux:false`，再加 200–300ms 节流 | `sessionListStore.ts:397-405` | 一次 focus 4 次 → 1 次；与 §5 P0 第一条叠加生效 | §9.1 |
| **P1′** | `projections` 结果会话内共享一份 | `useSessionPermission.ts:315`、`useChatSession.ts:2679` | 2 → 1 | §9.3 |
| **P1′** | `fetchEmployeeSessionIds` 补 in-flight Promise（与 §5 P1 同项，此处补明确落点） | `useSidebarSessions.ts:145` | 冷启动 2 → 1 | §4.1 R3 |
| **P2′** | 两条 4s 空轮询：无挂起项时降到 15–30s，或改后端 SSE 推送 | `PermissionAskBar.tsx`、`userQuestionStore.ts` | 停留期请求条数大幅下降 | §10 |

> §5 的「如果只做一件事」仍然成立：**P0 第一条（aux 真门禁）不改任何后端契约即可省 1.7 MB**。P0′ 是同一优先级下「几乎零风险」的加法 —— 直接复用项目里已验证过的 `config/get` 缓存范式。

### 11.2 增补后的验收指标

在 §6 原有指标之外，再按**两个相位**分别验收：

- **打开期（样本 B，点开一次会话）**：22 条 → **约 10 条**。`get` 4→1、`selectModel`/`setModel` 各 2→1、`projections` 2→1、`listBySession` 保持 1；`list`/`listDeleted` 由 §5 P0 收敛。
- **停留期（样本 A，122 秒）**：41 条 → 约 12 条（§6 原指标），**再叠加**两条 4s 空轮询从 ~60 拍降到 ~8~16 拍。
- **体积与条数分开报**：体积看 `session/list`（198 KB → ≤80 KB），条数看 4s 空轮询与三件套次数，避免用「总请求数下降」掩盖掉某一条链路没修。
- **回归护栏**：`main.tsx` 不重新引入 StrictMode；`SHOW_TASK_CENTER` 置 true 后应确认 3s 轮询只在入口可见时开表（`Topbar.tsx` 的收敛不能被改回去）。

---

## 12. 增补：口径与排除项（对应 §7）

- 两份样本**互补、非同一次录制**：A = 停留 122 秒，B = 点开瞬间。任何「某请求不在这份样本里」的观察，都要先判断是相位不同还是真被删掉了。
- 样本 B 是**截图人工读数**（只有 URL 末段），端点对齐依据是源码调用点；§1.1 的 `rpcId` 去哈希 / sha1 证据**只适用于 A**，B 的重复判定是「同一 sessionId + 同一方法 + 同一时刻出现多次」的结构判定，不是字节级判定。
- 「9 组三件套对应 9 次切会话」仍是推断（§7），但可新增一条**排除项**：**不是 StrictMode 双跑**（§9.4），也不是定时器（间隔不规则，§1.3）。
- §4.3 判 `taskPendingSummary` / `dasep-cloud/status`「不建议动」的结论不变 —— 增补的两条 4s 空轮询是**另外两个端点**，不与之冲突。
- 本增补只做文档梳理与源码核对，**未改动任何运行代码**；§5 / §11 的改动项均为待评审建议 —— **该状态已于 2026-11-14 更新，见 §13**。

---

## 14. 专章：`/api/session/list` 到底是什么、谁在用、为什么每开一个会话都打

> 对应问题：「这个接口是干嘛的，每次打开一个会话都会访问，而且返回的数据很多，看看在哪里用」。

### 14.1 它是什么：DSH 官方的「全量会话摘要」端点，不是「当前会话」

- **路径**：`POST /api/session/list` → channel `session`、method `list`，由 DSH vendor 的
 `packages/api/session-controller` 注册（`namespace: 'session'`）。
- **客户端形参**：`{ _request: {} }` —— **只有一个占位参数，没有任何过滤/分页/limit 入参**
 （`services/client.ts:929-930`，注释记录了形参名必须带下划线，传 `{}` 会被 gateway 判
 `arguments-invalid`）。
- **服务端实现**（`vendor/.../api/session-controller/src/list.ts`）：
 1. `ctx.sessionQuery.listSessions(signal)` —— 读出**磁盘上所有可见持久化会话**（`list.ts:147`）；
 2. 逐条分流：`ctx.sessions.get(id)` 有活会话对象就用 `summaryFor(live)` 现算；
 没有就进 `cold` 队列用 `summarizeCold(record)` 读投影缓存（`list.ts:152-174`）；
 3. 每行 = `sessionId` / `updatedAt` / `agentAvailable` / `formatStatus` / `running` /
 `blank` / `cwd` / `parentSessionId` / `origin` + **`projections`**（`list.ts:125-138`）；
 4. `updatedAt = max(header.createdAt, sessionListMetadata.lastPromptAt)`（`list.ts:367-370`）；
 5. **按 `updatedAt` 降序排序后全量返回**（`list.ts:176`），无截断。

所以它不是一个「列表接口」，而是**一台把每个会话的摘要投影都现算一遍的扫描器**：
返回 281 行里，只有 5 个字段是 dasep 侧真正消费的（`types.ts:113-126`：`sessionId` /
`updatedAt` / `cwd` / `blank` / `running`）。

### 14.2 为什么「返回的数据很多」

| 来源 | 量化 |
|---|---|
| 会话条数 | 抓包样本 A：**281 条**，单次响应 198,181 B |
| `projections` | 每行都带 `summaryKeys()` 全集（16 个投影），合计 **占 60.8%**（133,947 B / 220,337 B） |
| 侧栏不用的投影 | `workingDirectory`(93 B/行)、`tokenUsage`(90 B/行)、`modelSelection`(64 B/行)… |
| 前端还会丢掉的行 | 数字员工会话（靠 `dasep-employee/employee/sessionIds` + cwd 正则二次剔除） |

耗时也来自这里：**活会话的投影第一次要遍历整个内存事件日志**（`projectionsFor` →
`ctx.sessionProjections.snapshot`，`list.ts:304-330`），之后才增量；再叠加每 `listWorkSliceMs=16ms`
一次 `scheduler.yield()`。样本 A 里 0.41–1.50 s 的抖动就来自这一步。

### 14.3 谁在用（§16 收口后**只剩 1 个直接调用点**，在 `dasep-component`）

| # | 调用点 | 用途 | 缓存/单飞 |
|---|---|---|---|
| 1 | `store/sessionListStore.ts#fetch` `rpc.listSessions()` | **唯一**直接调用点：侧栏 / 工作空间浮层 / 任务中心的会话行数据源（样本 A 的 9 次全在这里） | `dshList.refresh()` 单飞 + §13.1 R2 复用窗口 + §16 的 host 侧 3s 基线复用 |
| 2 | ~~`hooks/useSlashCommands.ts#resolveAgentId()`~~ | 已改读 `readSessionListSnapshot()`（见 §16） | 无需自建缓存 |
| 3 | ~~`hooks/useFileReferences.ts#listSessionsCached()`~~ | 已改读 `readSessionListSnapshot()`（见 §16） | 无需自建缓存 |

> `session` 命名空间下还有一个 `search` 方法（`list.ts:202`），是会话搜索，与列表无关。
> `dasep-modules/*`（员工 / 业务）**不直接调** `session/list`，它们读 `sessionListStore` 快照。

### 14.4 为什么「打开一个会话」必然打一次

打开会话在壳里的链路是（全部在自有侧，逐行可查）：

```
点击会话行 → onOpenChat(sessionId)                      // useSidebarSessions.ts#openChatIn:521
  → App.openChat：setSession(id) + setPage('chat')      // App.tsx:135-140
  → useEffect[session]：setActiveSession(id)            // App.tsx:96-100
  → sessionActivityStore.setActiveSession(id, 'shell')
      ├─ advanceRead(id)：把该会话已读水位推到最新（绿点立刻消失）
      ├─ syncPolling(sessions)：有后台 running 会话才开 3s 表
      └─ void refreshSessionList()                      // sessionActivityStore.ts:235
```

关键点：**这一步要的不是「这个会话的历史」，而是「侧栏每一行的状态位」**——
`running`（转圈）、`updatedAt`（相对时间）、`unread`（绿点）三样都只能从 `session/list`
的整表快照里推导（`sessionActivityStore.ts:15` 明写「直接取自 `running` 字段，无需新接口」）。
而 DSH 没有「订阅单个会话状态」的接口，`workspace/follow` 流只推归档集合，
所以**只能整表重拉**。这就是「打开一个会话 = 一次 198 KB」的结构性原因。

叠加在同一次点击里的其它刷新（改完后仍然存在）：
- 回合结束 500ms 后 `refreshSessionList({aux:false})`（`Chat.tsx:246-260`，只拿 `updatedAt/running`）；
- 首条提问 autoTitle 后 `refreshSessionList({force:true})`（`useChatSession.ts:2306-2311`）；
- 窗口 focus / visibilitychange（`sessionListStore.ts:460-464`，受复用窗口约束）；
- 挂载时的 `started` 首拉（`sessionListStore.ts:456-459`，只一次）。

### 14.5 现在已经抑制到什么程度（§13.1 R2 之后）

- `refreshSessionList` 用**内容指纹**（只取 `sessionId/updatedAt/running/blank/cwd`，**刻意不含
 projections**，否则投影抖动会被误判成变化）判断「数据变没变」：
 连续未变 ⇒ 依次放到 `1.5s / 4s / 10s / 20s` 才真拉一次；一变立即归零；封顶 20s。
- 所以「每开一个会话都打」**没有消失，只是被限流**：距上次成功拉取超过当前窗口（最长 20s）就
 真拉一次；`force:true` 的写操作路径（新建/fork/改名/撤销归档/autoTitle 等 10 处）无条件拉。
- **单次体积仍是 198 KB** —— 因为瘦身落点在 vendor 投影层，铁律不许改（见 §13.2）。

### 14.6 还能往下压的两条自有侧路子（不改 vendor）

| 路子 | 做法 | 收益 |
|---|---|---|
| **A. host 薄壳裁剪** | 在自有 host 侧新增 `/api/dasep-session/list`，转发 `session/list` 后只保留 5 个字段（丢掉 `projections` 与 `agentAvailable/formatStatus/parentSessionId/origin`），前端改调薄壳 | 198 KB → **约 78 KB（-61%）**，前端解析/GC 同步下降 |
| **B. 条件请求** | 薄壳里用 `updatedAt` 集合做 ETag，命中 `If-None-Match` 返回 304/空 delta | 数据没变时请求仍在但**几乎零体积**；与 R2 的窗口叠加后，20s 一次的代价可忽略 |

> 若要做，A 是第一步（纯裁剪、语义不变）；B 需要薄壳维护一份「上次返回的指纹」，并处理多 origin 并发。两条都不碰 `vendor/deepseek-harness`。
> **具体改法已单独成文**：`docs/dasep/session-list-push-and-thin-endpoint-plan.zh.md`
> （A 案 = `api-remotes` + 前端订阅 `$events`，撤掉 3s/5s/切会话/回合结束四类全量；B 案 = 宿主端点带 cwd 条件 + 只回 5 字段）。

---

