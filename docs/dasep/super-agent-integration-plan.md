# dsh-superagent × DASEP：集成方案（修订版）

> 初版经评审后重写。评审指出的模型语义偏差已全部采纳；评审对 DASEP 现状的三条假设经代码核实不成立，证据见第 7 节。
> 评估对象：`github.com/deepseek-ai/dsh-superagent-prototype`（2026-10-31 首提交，MIT），已核对 docs/001、002、007、008 与 package.json。

## 0. 事实基线

| 项 | 值 |
|---|---|
| 原型形态 | TypeScript cordis 插件，不是 bundle |
| 其 peer 要求 | `@deepseek-ai/dsh-*@^0.2.1-alpha.2` |
| DASEP 现役 harness | `0.1.7-rc.2`，peer 不匹配，**不能直接挂载** |
| 原型运行时依赖 | proper-lockfile 4.1.2 + zod 4.4.3 |
| 仅移植 src/core 时 | 零第三方依赖，zod 不会被引入（见 7.2） |

## 1. 域模型精确语义（本次修正重点）

```
Ticket ──1:N──> Assignment ──1:1──> Report
   │                                   └─ progress / waiting / ready / blocked / failed / dropped
   ├──1:N──> Attention（待人工决定，独立于 Report）
   ├──N:M──> Subscription（Thread）
   └──1:1──> Mandate（不可变）
```

| 概念 | 精确语义 | 常见误解 |
|---|---|---|
| Ticket | 顶层只有 open / ended 两态 | 误以为 Ticket 上有等待或受阻字段 |
| Assignment | Ticket 到某个 Executor 实例的绑定，一个 Ticket 先后可有多个 | 误以为一次派工定终身 |
| Report | 一份 Report 属于一次 Assignment，不属于 Ticket | 误以为一个 Ticket 只有一份 Report |
| Attention | 挂在 Ticket 上的人工问询，与 Report 并列 | 误以为它是 Report 的某个取值 |

对建模的直接影响：

1. 「执行中 / 待确认 / 挂起」不是 Ticket 字段，必须聚合 latestAssignment + Report + Attention
2. 领域实体共 **8 个**，不是此前写的 3 张表所能覆盖，见下表
3. Ticket 复用现有 dasep_task，但 dasep_task.status 是生命周期与进展的混合体，新能力建**新表**，不迁移旧数据（见第 9 节双跑策略）

| 实体 | 存储形态 | 能否内嵌 JSON | 说明 |
|---|---|---|---|
| Thread | 逻辑标识即可，**不一定要物理表** | 可 | IM 可用会话键，Webhook 可用业务主键；但**领域层必须持有 Thread 标识**，否则 Subscription 回流失效 |
| Trigger | **独立表** | 不可 | 审计与幂等的单位（幂等键已有 `source_key` 可直接对应） |
| Ticket | 复用 `dasep_task` | — | 顶层状态改造为 open / ended 双轨并存 |
| Mandate | **独立表或 Ticket 上的不可变列** | 不可丢弃字段 | strength + scope + policyVersion 快照，**建单后禁止 UPDATE**，见下方断言 |
| Assignment | **独立表**（含 seq） | 不可 | 一次 Ticket 可有多次派工 |
| Report | 可内嵌 Assignment | 可，但需保留六态语义 | 每份 Report 归属单次 Assignment |
| Subscription | **不是独立表** | Ticket 上的 `follows` 字段 | 依原型 007 文档第 273 行：Ticket 关注的 Thread 存于 Ticket 自身的 `follows` |
| Attention | 独立表 | 不可 | 待人工决定，与 Report 并列 |

> 可内嵌不等于可省。**只要合进 JSON，应用层必须保留全部不变量断言**，DB 层面合并不代表校验逻辑可以丢。

## 2. 三层集成边界

| 层 | 内容 | 处置 |
|---|---|---|
| 吸附 | src/core：model、ports、engine、intake、evals、tickets、assignments、stage、memory | 直接取，零外部依赖 |
| 重写 | 六个 port：Repositories、Policy、SourceScope、Assessor、Executor、Outbox | 用 DASEP 现有资产实现 |
| 不碰 | src/sources、src/app、src/infra、client | 内有 8 处平台渗漏 |

## 3. 职责边界：Mandate 不等于业务权限

两套机制叠加，不是替换：

| | Mandate（引自原型） | DASEP 现有 RBAC + approval_task（保留） |
|---|---|---|
| 回答的问题 | 这个 Ticket 可否自动启动 Worker、在什么 scope 内 | 这个操作允许不允许执行、谁批、是否在数据域内 |
| 粒度 | 工单级，带 policy version，不可变 | 工具调用级、数据域级、租户部门级 |
| 覆盖范围 | 原型没有数据权限、租户、部门、业务域 | DASEP 的强项：风险分级、多端裁决、幂等重放、转派 |
| 是否冲突 | 不冲突：Worker 真正调工具时仍走 Harness 工具 allowlist 加 DASEP approval_task | — |

一句话：Mandate 管「接不接、自动到哪一步」；DASEP 的审批与 RBAC 管「每一步能不能做」。

## 4. 六个 port 对接表

| Port | 用 DASEP 什么实现 | 备注 |
|---|---|---|
| Repositories | 先 core/memory.ts 跑测试，再换 SqliteAppDb 上的新 repo | 见 7.1 外键已开 |
| Policy | permission-matrix.json + capabilityAllowlist + dasep_approval_task | 用 DASEP 更强的这层替换原型简陋 Policy |
| Executor | 一个 Ticket 可产生 0 到 N 个 session，不是一对一 | 现有 session_key=taskId 需扩成 taskId:assignmentSeq |
| Outbox | dasep_im_outbox + approvalService 回执通道 | |
| Assessor | Gate 沿用现有规则；Assessment 需新增分支 | 见下 |
| SourceScope | 新写 Webhook Source + IM 桥改造 | 位点必须落在 DASEP 自己的库，core 只定义接口 |

Assessor 的改造量此前被低估，需补齐三条分支。现有 employee-matcher 只有「给已有角色打分」：

1. accept：建 Ticket 并派工（现有 matcher 已覆盖）
2. ignore：丢弃事件（缺失）
3. 生成 Attention 直接问人、不派工（缺失）

## 5. 事件摄入与巡检必须分离

| 机制 | 实现方式 | 理由 |
|---|---|---|
| Source 事件摄入 | 优先 Webhook 推送，不能只依赖轮询 | 全部压到 60 秒轮询，事件延迟不可接受 |
| Watchdog 巡检 | 挂 supervisor 现有 60 秒 tick（已有 supervisorBusy in-flight 锁） | 禁止新开独立定时器，多定时器必竞态 |

原型 Engine 本来就是事件驱动加轮询两套路径，只取一套会失真。

## 6. Subscription 的安全契约（硬约束）

「后续消息绕过 Eval 直达 Worker，且不授予新权限」是业务安全约束，不是消息转发逻辑。

落地要求：在 Subscription 回流通路上显式校验并拒绝 Mandate 授权等级提升，并把该断言写成单测。现有 im_reply_route 只做路由，没有这个契约。

## 7. 经核实的技术事实（纠正三条外部假设）

### 7.1 SQLite 外键：DASEP 已经开启

dasep-storage/src/db/sqlite-app-db.ts 第 31 至 35 行：

```ts
db.exec('PRAGMA journal_mode = WAL')
db.exec('PRAGMA foreign_keys = ON')
db.exec('PRAGMA busy_timeout = 5000')
```

且现有 DDL 已使用 13 处 REFERENCES。所谓「SQLite 外键默认关闭」的风险在 DASEP 不适用。
但外键管不了跨行不变量（例如 Ticket 已 ended 却仍有 running 的 Assignment），这部分仍需应用层 CAS 复核，现有 dasep_task.revision 乐观锁可直接复用。

### 7.2 zod：DASEP 完全没在用

根 package.json、node_modules/zod、源码中的 `from 'zod'` 均为空。因此不存在 zod3 到 zod4 的破坏性升级问题。
且 zod 位于 src/policy.ts（core 之外），只移植 core 不会引入 zod，该风险彻底消失。

### 7.3 MemoryRepositories 支持嵌套回滚

007-architecture.md 第 314 行原文说明它是 Store 的内存版仓库，保持 Store 的顺序并支持 nested rollback，用于领域测试。
即「内存实现不做事务」不准确；它有嵌套回滚，适合做领域逻辑原型验证。
但它仅供测试，不上生产；迁移到 SQLite 的真实成本是复现领域不变量，而不是补事务。

## 8. 风险评估（更新）

| 风险 | 评级 | 处置 |
|---|---|---|
| 领域实体建模不全 | 高 | 按第 1 节的 8 个实体建齐；Trigger 漏了丢审计，Thread 漏了回流作废 |
| Executor 状态回调缺失 | **高** | 只改 session_key 不写回调，会出现「能派工但永远不知道执行结果」，引擎空转 |
| 领域不变量未复现（ended 却仍有活 Assignment） | 中高 | 三条硬断言见 9 节；DB 外键保护不了，必须应用层 CAS（revision）+ 迁移脚本内置一致性断言 |
| Attention 无法触达真人 | 中高 | Outbox Port 必须做，否则 Attention 只落库不外发，人永远看不到 |
| Source 位点丢失导致重放 | 中 | 位点表落 DASEP 库；core 只定义接口 |
| Source 全轮询导致延迟 | 中 | Webhook 优先，tick 只做兜底巡检与补偿 |
| 引入 zod 冲突 | 已消除 | core 不依赖 zod |
| SQLite 外键缺失 | 已消除 | 已开启 PRAGMA foreign_keys |

## 9. 落地顺序（10 步，含可复用资产）

每一步标注 DASEP **现成可复用的东西**——这些决定了真实工作量是「适配」还是「从零」。

1. ✅ **引 core + MemoryRepositories 跑领域单测**。零 DB 改动，先验证模型是否合用；不合则此时止损，成本最低。**已完成，见第 11 节**
2. ✅ **建领域表并复现不变量断言**。Trigger、Mandate、Assignment、Report、Attention 落库；Thread 用逻辑标识；Subscription 是**双向**的（`Thread.subscriptions` 记「哪些工单订了这个话题」，`Ticket.follows` 记「这个工单跟了哪些话题」）；Ticket 先写新表，不与 dasep_task 混。**已完成，见第 12 节**
3. ✅ **Policy Port 适配器**：按准入表判定「这条事件能不能起工单、凭什么(explicit/inferred)」，产出不可变 Mandate 快照。**只用员工/团队配置与模块设置，不碰 `permission-matrix.json` 与 `dasep_approval_task`** —— 那两样是「每一步能不能执行」，属第 3 节划定的另一条轴。**已完成，见第 13 节**
4. ✅ **Executor Port + 状态回调**：一次派工 = 一条独立任务会话（键 = `<ticketId>-a<seq>`），同步入队、串行出队。**回报闭环已打通**：`assignmentStarted` / `inputsDelivered` / `deliveryFailed` / `turnEnded` / `report` 五条路径各有测试钉住；汇报靠派工提示词里的 `[TICKET_REPORT]{...}` 标记，**解析不出就不猜**（宁停「执行中」，不静默收尾）。`progress(id, expectedRevision, patch)` 仍是任务板那条老链路，工单这条走自己的 `report`。**已完成，见第 14 节**
5. ✅ **Assessor 补 ignore 与 Attention 分支**（accept 已由 `employee-matcher` 覆盖）。**已完成，见第 15 节**
6. ✅ **Outbox Port**：问询投递 + 人的答复**回灌成 Trigger** 喂回引擎。**落点与原方案不同**：不复用 `approvalService`（工具授权，按 toolName/callId 锚定、只有允许/禁止）也不直接用 `dasep_im_outbox`（CHECK 限定 wechat/qq、一次性文本），改为自建 `dasep_ticket_ask` 表把 IM 回发降级成**投递器之一**。原因见第 16 节。**已完成，见第 16 节**
7. ✅ **Source：Webhook + 位点持久化**，IM 桥改造为 Source 的一种，同时维护 Thread 逻辑标识。**已完成，见第 17 节**。
   `Trigger.id` 确定（`<source>:<eventId>`）⇒ 重放即去重；位点 `<ISO>#<12 位序号>` 定宽 ⇒ 字典序 = 时间序，
   只有推送型 feed 需要；四个来源适配器（群聊 / IM / webhook / 界面）+ 来源开关。
   **运行时接线留到第 10 步**：`explicit` 不受接单模式约束，此刻接上会与现有「@员工 → 任务板」链路重复派活
8. ✅ **Subscription 通路** + 写死下方三条断言。**已完成，见第 18 节**。
   三条断言各三道防线（纯逻辑 / 仓储 / DB 触发器）；「回流不得提权」落成
   **消息照进、权限不涨**（强度截到 Mandate 上限 + `downgraded` 审计），不是拒绝消息。
   顺带把重复的文本归一化与外部时间解析提到 `dasep-common`（`utils/text-normalize.ts` / `utils/iso-time.ts`）
9. ✅ **Watchdog 适配器**挂 supervisor 现有 60 秒 tick（已落：`domain/ticket-watchdog.ts` + `ticket-watchdog-ports.ts` + `ticket-runtime.ts` 接缝，§19）。**不复用 task 的 SLA 字段**：工单的「上次有动静」全在 `Assignment` 的时间戳里（`report.at` / `deliveredAt` / `idleAt`），下沉到 task 那套 `sla_state` 反而要双写两份状态
10. **双跑验证**：新 Ticket 模型与老 dasep_task 并行，逐步切流量，最后再评估是否迁移历史数据

### 三条硬断言（内存单测覆盖，迁移后必须在应用层重新实现）

1. **Mandate 不可变**：Ticket 创建后 Mandate 记录禁止 UPDATE，需要新授权只能新建 Assignment
2. **ended 的 Ticket 禁止新建 Assignment**：数据库外键保护不了，必须在 Repository / Engine 层断言
3. **Subscription 回流禁止提升 Mandate 授权等级**：回流消息不得扩大工单原始自治权限

### 迁移策略：优先双跑，不急着迁历史数据

dasep_task 带 `CHECK` 约束且 `WITHOUT ROWID`，SQLite **改不了 CHECK**。旧表改名重建的路径技术上可行，但线上大表拷贝会锁库。

**更稳的默认做法**：新 Ticket 模型写新表，老业务继续用 dasep_task，两者并行，不迁移历史数据。只有业务确认要全量切到新调度层时，再按 `EMPLOYEE_SESSION_MIGRATE_V2_SQL` 的现成范式（旧表改名 → 新 DDL → 拷数据 → 删旧表，幂等自愈）做一次性迁移。

## 10. 结论

取 src/core 的领域模型，让 Ticket 成为一等公民：自持状态、多次派工、可承接后续消息。
业务权限、审批、租户体系全部沿用 DASEP 现有更强的一层。
两者是叠加关系，不是替换。

## 11. 第 1 步验证结果（已完成）

**落位**：`dasep-modules/dasep-employee/backend/src/domain/ticket-core/` —— 15 个文件，上游 commit `6337fc8`（2026-10-31），**内容零改动**，来源与升级流程见该目录 `UPSTREAM.md`。
**契约测试**：`tests/ticket-core.test.ts` —— 12 例全绿，覆盖 MES 告警接单、多派工、追问回流、停机恢复、状态聚合。

**为什么能零改动**：`tsconfig.base.json` 已开 `allowImportingTsExtensions` + `rewriteRelativeImportExtensions`，恰好就是上游的 `./model.ts` 导入风格，tsc emit 时自动改写成 `.js`。不需要 sed 改路径，也不需要 bundler。

### 六条实测结论

1. **Report 确实挂在 Assignment 上**。`retry` 会新建一次派工，旧派工的报告原样保留不被覆盖 —— 「一工单多派工、一派工一报告」成立，`dasep_task.status` 那种「生命周期与进展混在一个字段」的写法必须拆开。
2. **`ticketStage()` 已内置**，前端不需要自己写状态聚合分支。但要知道优先级：`attention` 高于 `blocked` —— 挂了且带开放问题时是 `action: 'answer'`，不是 `'blocked'`。
3. ⚠️ **`ready` 即收尾**：没有 follows 时，worker 报 ready 工单立刻 `completed`。所以企业场景的 **「完工待人验收」不能用 ready 表达**，必须 `bindThread` 绑一个验收话题（审批单 / 设备科确认单），等 `threadClosed` 才结束。**这是 DASEP 落地唯一需要前置决策的点**，它决定验收闸放在 Ticket 内还是审批中心。
4. **`Mandate.basis` 连命中规则一起入账**（`rules: ['mes-alarm']`），审计粒度比预期细，直接可用，不用另建关联表。
5. **「ended 禁止新建派工」上游已内置**：`report` / `note` / `bindThread` / `followForContext` 对已结束工单一律抛 `ticketEnded`。DASEP 只需在 SQL Repository 实现里保住这个语义，不需要重新设计。
6. **人停掉的工单不会被机器事件唤醒**（`ended.by === 'human'` 后不再接收新输入），等于 Mandate 已撤回 —— 与 DASEP「人可随时接管」的直觉一致，不需要额外拦。

**判断**：模型在「告警自动接单 / 人工派单 / 追问回流 / 停机恢复」四条路径上都说得通，可以进第 2 步建表。进之前先把第 3 条（验收闸）定下来。

## 12. 第 2 步落地：五张表 + 同步仓储（已完成）

**验收闸的决策**：采用**方案一（绑验收话题）**——模型原生，不引入额外抽象。企业要「完工待人验收」时，建单阶段 `bindThread` 绑一个验收话题（可以是 DASEP 的审批单、设备科确认单，本质就是一个「会关闭的话题」），工单在 `ready` 后停在 `person/review`，`threadClosed` 才收尾。这样 `follows` 列成为验收闸的唯一载体，不需要动 `dasep_approval_task`。

### 5 张表（`db/ticket-schema.ts`）

| 表 | 承载什么 | 内嵌的 JSON 列 |
|---|---|---|
| `dasep_ticket_thread` | Thread：订阅关系、评估状态、待评估队列 | `subscriptions` / `context_ids` / `correlated` / `pending` / `evaluating` / `meta` |
| `dasep_ticket_trigger` | Trigger + TriggerDisposition（1:1 并入） | `threads` / `actor` / `channel` / `meta` / `disposition` |
| `dasep_ticket` | Ticket + Mandate + Attention + inputs + follows | `mandate` / `channels` / `ended` / `attention` / `inputs` / `undelivered` / `follows` / `answers` / `origin` / `execution` / `delivery` |
| `dasep_ticket_assignment` | Assignment + Report（一派工一行一份报告） | `report` |
| `dasep_ticket_decision` | Decision：审计链（命中规则、证据、policyVersion） | `trigger_ids` / `reason` / `mandate` / `audit` |

**两个刻意的设计选择**：

1. **时间列是 `TEXT` 存 ISO，不是 `INTEGER` ms**。领域层（`model.ts#isoTime`）要求时间规范化成 ISO 以便**按字典序比较**（`input.at > report.at` 这类比较遍布全领域）。存 INTEGER 就得改写每一处比较——那就不是吸附而是重写了。这与 DASEP 其余表的惯例**有意不同**，别去「统一」。
2. **Subscription 没有独立表**。`Thread.subscriptions`（哪些工单订了这个话题）与 `Ticket.follows`（本工单跟了哪些话题）是同一关系的两个方向，各留在所在行里。`receive` 的 fan-out 因此只需读一行 thread，不用 JOIN。

### 决定性技术事实：仓储必须是同步的

上游 `Repositories` 全部方法**同步**（`atomic<T>(work: () => T)` 要包同步工作单元），而 DASEP 的 `IAppDb` 面是 async。**但这个矛盾是假矛盾**：`SqliteAppDb` 底层就是 `node:sqlite` 的 `DatabaseSync`——同步本体，只是被 async 包了一层。

所以 `db/ticket-sql-repo.ts` 自己持有 `DatabaseSync`，**不改 common / storage 任何接口**。放开连接符合 DASEP「每插件一连接」的现状（WAL + busy_timeout 已配）；`foreign_keys` 是连接级 PRAGMA，新连接自己开。`atomic` 用 `BEGIN IMMEDIATE`（先读后写时 deferred 会绕过 busy_timeout 直接 BUSY），并带嵌套深度计数。

### 双后端对拍抓到的两个真 bug

同一套用例（`tests/ticket-core.test.ts`）对内存与 SQLite 各跑一遍，立刻暴露两处——**都是只看代码发现不了的**：

1. `tickets.active()` 我在 SQL 里多写了 `ended IS NULL`。而内存实现**故意不过滤 ended**：`evaluateDue` 正是靠「已结束但仍有未投递输入」把工单唤醒（人发一句话让结束的工单继续）。加上这个条件会让「追问续聊」在 SQL 后端下**静默失效**。
2. `trigger.addressed` 是裸字符串列（`mention` / `direct`），读取时却按 JSON 解析 → `Unexpected token 'm'`。

### 验证结果

- `tests/ticket-core.test.ts` **25/25**：12 个用例 × 2 后端 + 1 个「换连接重开同一文件」的真重启用例（验证 Mandate / 报告时刻 / 打开的问题都跨重启存活，且已报 `blocked` 的派工不会被无脑重跑）
- DDL 实测：5 表 + 3 索引幂等建成；`ON DELETE CASCADE` 生效；`CHECK (state IN (...))` 能拦住脏状态
- 模块后端 `tsc` 0 错
- 建表已挂进 `ensureDigitalEmployeeSchema` 的**首建分支与老库补建分支两处**（历史上 S26 lead_intent、G1 routine 各因只写一处而长期缺表）

## 13. 第 3 步落地：Policy 端口适配器（已完成）

### 落位（全部在数字员工模块内，主程序零引用）

| 文件 | 职责 |
|---|---|
| `backend/src/domain/ticket-policy.ts` | **纯函数**：由事实快照造 `Policy`（`gate` / `revalidate` / `admitsInferred` / version） |
| `backend/src/ticket-policy-facts.ts` | **异步装配**：读员工 + 团队 + 模块设置 → 快照（有 I/O 的一层单独隔离） |
| `backend/src/domain/employee-settings.ts` | 新增 `ticket` 设置组（config.yml 的 `employeeModule.ticket`，**不动数据库**） |
| `tests/ticket-policy.test.ts` | 27 例（准入表 / 接单模式 / 重校验 / 版本 / 端到端） |

为什么快照而不是「Policy 直连 DB」：Mandate 记的是**接受那一刻**的策略。若 `gate` 每次现读库，就退化成「策略随时漂移」——正是原型拒绝的做法（改了不撤回，把变更**投递**给对应派工）。快照 + 版本号让「当时凭什么接」可追溯；改策略走 `engine.policyChanged(from, to)` 显式投递。

### 三个实现决定（都有明确的错法）

1. **接单模式取最窄**：员工覆盖 ∩ 团队（`routingPolicy.acceptMode`）∩ 模块默认。
   与「沙箱档团队只收窄」同一条规矩——**团队不能比员工更放权**。
2. **准入表 fail-closed + 家族回退**：来源没配准入行 ⇒ 不接；但 `webhook:mes` 可退回 `webhook` 行。
   回退只到**家族**一级，不会退到「任意来源」——否则「随手加个新告警源」就等于给所有员工开了自动接单。
3. **inferred 必须把当时的模式写进 `basis.observation.mode`**：`observe` 与 `auto` 产生的 Mandate 强度同为 `inferred`，事后只有这个字段能说清「当时是只观察，还是真能自动接活」。

### 一处真缺陷（写测试时暴露）

初版 `inferred` 出口没写 `observation.mode` —— 审计里 observe 与 auto 的凭据**完全同形**，事后无法复盘「这单是只观察时记下的，还是真自动接的」。已修，并由 `B2` 用例钉住。

另外一条不是 bug 但很关键：默认值必须**保守**。`acceptMode` 默认 `observe` + `enabledRules` 默认空 ⇒ **一条 inferred 都接不了**（`explicit` 指派照常）。
「自动接活」必须有人显式打开两处开关，不是装好就跑。

### 一条边界修复：不进共享桶

`domain/index.ts` 是**前后端共用**的桶（前端经 `@domain` 引用）。`ticket-policy.ts` 依赖 `ticket-core`（backend-only，且上游文件含 `findLast` 与未使用导入），一旦进桶，前端 `tsc` 就会去检查上游 15 个文件并报一堆无关错（`noUnusedLocals` + 低 lib）。
所以 `ticket-policy` **故意不进桶**：后端按路径直接引 `./domain/ticket-policy.ts`。这是「模块自包含」规律的延伸——**共享桶只放前后端都要用的东西**。

### 验证结果

- `tests/ticket-policy.test.ts` **27/27**：准入表 10 例、接单模式 4 例、重校验 7 例、版本 3 例、端到端 2 例（真 Policy + 真引擎：Mandate 落库带准入格与命中规则；`observe` 下引擎拒接 inferred）
- 三套合计 **79/79**（digital-employees 27 + ticket-core 25 + ticket-policy 27）
- 模块后端 `tsc` 0 错；host `tsc --noEmit` 0 错；模块前端仅剩 `dasep-component/chainEntries.ts` 的**预存**未用变量错误（非本次改动）
- **主程序零改动**：`dasep-desktop` 侧本轮只新增了模块内文件，工作台 / 新建任务 / 普通对话的链路一行未动；工单层尚未接入任何运行时（接入是第 4–7 步）

## 14. 第 4 步落地：Executor + 状态回调（已完成）

### 落位（全部在数字员工模块内）

| 文件 | 职责 |
|---|---|
| `backend/src/domain/ticket-executor.ts` | **纯逻辑**：同步入队 + 串行出队、会话键、派工/追加提示词、汇报解析 |
| `backend/src/ticket-executor-ports.ts` | **装配**：会话服务 → `TicketSessionPort`（`openTaskChat`/`sendTaskChat`/`promptQueue`/`cancelTurn`） |
| `backend/src/db/ticket-schema.ts` | `dasep_ticket` 加 `owner_employee_id`（+ 老库幂等补列） |
| `backend/src/db/ticket-sql-repo.ts` | `ownerOf` / `setOwner` |
| `tests/ticket-executor.test.ts` | 19 例（真引擎 + 真执行器 + 假会话端口） |

### 四条设计决定

1. **一次派工 = 一条独立任务会话**，键 `<ticketId>-a<seq>`。
   不用 `ticketId:assignmentId`：DSH 员工任务会话键只接受 `[\w-]{1,64}`，两个 32 位 hex 拼起来 65 位且冒号非法。
   用数组下标而非 assignment id：`assignments` 是 append-only 的，下标稳定。
2. **同步入队、串行出队**。上游 `Executor` 三个方法都是同步的（在引擎 `atomic()` 里调，不能 await），
   而真实开会话是异步的。同一派工的所有 op 走一条顺序链，`deliver` 因此绝不会抢在 `start` 前面。
3. **"谁执行"不进领域模型**。上游 `Ticket` 刻意不含 worker —— 那是 Executor 的决定。
   所以单独一列 `owner_employee_id` + 两个方法，不改 `Ticket` 类型。**NULL = 不派工**（fail-closed）。
4. **汇报靠约定标记，不靠猜**。派工提示词要求员工在回复最后一行输出
   `[TICKET_REPORT]{"state":"ready","summary":"..."}`；解析器校验 state 枚举、summary 非空、`ready` 不得带 question。
   拿不到合法标记时**只记 `turnEnded`**（空闲时刻），绝不从自由文本推断 `ready` —— 那会静默把工单收尾，比卡住危险得多。

### 两处写测试时暴露的真缺陷

1. **追加消息丢了原文**。`TicketInput`（trigger 分支）只存 `triggerId` + 可选 `note`，不含正文 ——
   初版投给员工的只有「来自人的消息（06:00:14）」，人说了什么完全看不到。执行器因此加 `triggerText` 回查
   （`Repositories.triggers.get` 本就是同步的）。这个 bug 不报错，只是员工答非所问。
2. **多条汇报标记只清理了最后一条**。员工常先写一版又改，草稿里的原始 JSON 会漏进聊天/群消息。
   改成清理**全部**标记段。

### 一条被纠正的断言（不是 bug，是我记错语义）

`ticketStage()` 里「运行中」是 `{ stage: 'working' }`（**无 action**），`action: 'queued'` 才是排队中。
`working` 没有 `action: 'run'` 这一档 —— 前端判「已在跑」应该看 `stage === 'working' && action === undefined`。

### 老库迁移已验证

`dasep_ticket` 加列走 `ensureTicketSchema` 里的 `PRAGMA table_info` + `ALTER TABLE`，仓储构造里也有一份同样的兜底。
实测：老库（无该列）打开后自动补列、读写正常、二次 `ensure` **零 exec 且返回 false**（幂等）。
这是项目踩过两次的坑（S26 `lead_intent`、G1 `routine`）的另一面：新表要挂两处，**新列同样要挂两处**。

### 还没接的（第 6–7 步）

`reportTurnToTicket(executor, sessionId, text)` 是给宿主用的桥：抠标记 → 回报 → 记回合结束。
它还**没有**挂到真实的 `agent/assistant-stream` 捕获器上 —— 因为工单引擎本身还没被创建（要等第 6–7 步的运行时装配）。
现在的状态是：零件齐全、契约钉死、**但没通电**。主程序的新建任务 / 普通对话 / 工作台链路一行未动。

接的时候只需在 `employee-assembly.ts` 的 `flushReply`（end 帧后 500ms debounce 那个点）里加一句：
若该 `sessionId` 属于工单派工（`executor.assignmentOf(sessionId) !== undefined`），调 `reportTurnToTicket`，
并用返回的 `text` 作为回写正文（已剥掉标记）。

## 15. 第 5 步落地：Assessor 的 ignore 与「问人」分支（已完成）

### 落位（全部在数字员工模块内）

| 文件 | 职责 |
|---|---|
| `backend/src/domain/ticket-assessor.ts` | **纯判定**（零 I/O）：`accept` / `ignore` / `ask` 三态 + 规则表 + 阈值 |
| `backend/src/ticket-assessor-ports.ts` | **装配**：实现 `Assessor` 端口（`request` → 异步判定 → `engine.decide`）、ask 端口、owner 落库 |
| `backend/src/employee-matcher.ts` | 加 `matchRank` / `matchBaseline`（把模块设置的权重绑进判定，避免接线方漏传） |
| `tests/ticket-assessor.test.ts` | 33 例（纯判定 20 + 装配 8 + 真引擎端到端 5） |

### 三态是怎么落地的（第 4 节那条缺口补在哪）

第 4 节写的「生成 Attention 直接问人、不派工」在模型里**没有对应 outcome** —— `AssessmentOutcome` 只有
ignore / unavailable / accept / stop，而 `Ticket.attention` 必须挂在**已建**的工单上。所以落地方式是：

```
ask 分支 = decide({kind:'ignore', reason:{code:'askedHuman'}})  →  再发一条问人请求（TicketAskPort）
```

这条 Decision 是本地的、先落库的；问人请求是外部的、后发的。顺序反过来的话（先问人后落库），
落库失败会让人看到问题、而事件还挂在队列里等着被重复问。人的答复**不复用**这条 trigger，
而是作为**新 Trigger**（explicit）喂回引擎 —— 这是第 6 步的事。

### 四条设计决定

1. **强度决定严格度，不是一个标准套到底**。
   `explicit`（人在场点名 / 界面建单）是「人已经决定了」，只挡噪声与重复，**不对分数设门槛**；
   `inferred`（告警、群里顺口一句）是「机器自己判断」，必须先命中一条已配置规则，再对分数设下限与领先幅度。
   两种强度共用一套打分，只是最后一道闸不同。
2. **点名直接定人，跳过打分**。上游 `Trigger.addressed` 只说「点了我」，没说「点了谁」；DASEP 群聊的 @ 本来就知道是谁。
   IM Source 把员工 id 写进 `meta.employeeId`，判定层读到就直接派 —— 人点名了还靠打分猜，等于把已经确定的答案再猜一遍。
   点的人不在池（离职/停用）时退回打分，不派给不存在的人。
3. **门槛跟着权重走**。打分模型里，一个完全不对口的空闲员工也有 `load×1 + success×0.5` 分（默认权重下 0.25）。
   把 `minScore` 写死成常数，改权重（设置页可调）后就失真 —— 调高负载权重会让无关的人凭空过线。
   所以门槛 = `matchBaseline()`（按当前权重算）+ 增益，`matchRank` / `matchBaseline` 都从同一处设置读。
4. **先登记候选投递，再评估**。上游只在 `evaluation.delivered` 之后才计超时（`evals.ts#due`）。
   `request` 里第一件事就是 `candidateDelivered(evalId)`：这样即使判定卡住（候选池读不出、decide 抛错被吞），
   Eval 也一定会到期重排、最终落成「待处理问题」让人看见，而不是把话题永久挂成 active 让每个 tick 空转。

### 三处写测试时暴露的真问题

1. **寒暄判定只做整串精确匹配会漏掉组合**。「收到，谢谢」「好的没问题」都是群里最常见的形态，
   精确匹配一律漏 → 人 @ 员工说句客气话就会建出一张工单。改成**词表贪婪切分**（长词优先、能切完才算寒暄），
   并顺手处理了 emoji（`好的👌`）。
2. **`explicit` 不看规则，就必须更严格地挡噪声**。上面那条 bug 的全部危害都在 explicit 分支上：
   inferred 还有规则兜着，explicit 是直接放行的。所以噪声判定排在规则判定**之前**。
3. **「没有规则依据」在 webhook 来源上几乎不可能出现**。规则可以按来源命中（`webhook:mes` 的每条消息都算告警类），
   这是刻意的 —— 告警系统推来的每一条都该被看见。测试因此改用 IM 源来验证 `noRuleMatched`，
   否则这条分支永远测不到（这也是第一次跑就失败的原因）。

### 验证结果

- `tests/ticket-assessor.test.ts` **33/33**
- 五套合计 **131/131**（digital-employees 27 + ticket-core 25 + ticket-policy 27 + ticket-executor 19 + ticket-assessor 33）
- 模块后端 `tsc` 0 错
- **主程序零改动**：本轮只新增模块内 3 个文件（判定、装配、测试）+ `employee-matcher.ts` 两个导出；
  工作台 / 新建任务 / 普通对话链路一行未动，`dasep-desktop` / `dasep-storage` / `dasep-common` 零改动

### 还没接的（第 6 步）

ask 端口现在默认只写日志（`TicketAskRequest` 已定义完整：话题、问题、候选员工、审计）。
第 6 步把它接到 `dasep_im_outbox` + 审批中心，人的答复作为新 Trigger 回灌 —— 在那之前，
「问人」这一态的决策与审计是完整的，但人还看不到问题。

## 16. 第 6 步落地：问询通道（Outbox，已完成）

### 落位（全部在数字员工模块内）

| 文件 | 职责 |
|---|---|
| `backend/src/domain/ticket-ask.ts` | **纯逻辑**：渲染问询正文、解析人的答复、答复 → 新 Trigger、过期判定 |
| `backend/src/db/ticket-ask-store.ts` | **同步仓储**（表 `dasep_ticket_ask`）：CAS 答复、惰性过期、预算计数 |
| `backend/src/db/ticket-schema.ts` | 加第 6 张表（问询队列），进 `TICKET_SCHEMA_TABLES` 统一清单 |
| `backend/src/ticket-ask-ports.ts` | **装配**：`ask()` 落库+投递、`answer()` 回灌、群聊/IM 两个投递器 |
| `frontend/workspaces/employees/team-chat/TeamChat.tsx` | 群聊里剥掉 `<ticket-ask>` 机器块（只隐藏，不画卡片） |
| `tests/ticket-ask.test.ts` | 40 例（渲染解析 9 + 存储 6 + 装配 14 + 端到端 3 + 边界 8） |

### 一处对原方案的修正：不复用 `approvalService`，也不直接用 `dasep_im_outbox`

方案第 4 节写的落点是「`dasep_im_outbox` + `approvalService` 回执通道」。实现时两条都不合用：

| 候选 | 为什么不用 |
|---|---|
| `approvalService`（工具授权） | `ApprovalAskView` 按 `toolName` + `callId` **锚定会话里的 ToolCard**，前端弹条只有「允许/禁止」两个语义。工单问询没有工具调用，也不是二元许可（「派给谁」三选一、「要不要做」）。硬塞会让弹条无法锚定、按钮语义错，并把工具授权这条安全通道的语义污染掉 |
| `dasep_im_outbox` | CHECK 约束是 `channel IN ('wechat','qq')` + `chat_type IN ('dm','group')`，语义是「回发到 IM 外部」的一次性文本。问询需要状态机（待答/已答/过期/被取代）、候选列表、答复回灌，塞不进去 |

所以：**另立 `dasep_ticket_ask` 表**，IM 回发降级成**投递器之一**（`createImAskDeliverer`），
群聊是另一个投递器（`createChatAskDeliverer`）。投递器只负责「把已经落库的那条送出去」，
状态机永远在本地表里 —— 这样「送出去了但人没答」「没送出去但人从面板答了」两种情形都能表达。

### 四条设计决定（每条都有明确的错法）

1. **「不用处理」不产生 Trigger**。答复有三种：指派人、跳过、补充说明。跳过若也造一条 Trigger
   喂回引擎，判定层会在 **explicit 分支**（人说的话不受规则与分数约束）上**反过来建一张单** ——
   正好是「人说了不用做，系统照样做了」。所以 `buildAnswerTrigger` 对 skip 返回 `undefined`，
   只把问询标成 answered。
2. **答复事件的 `source` 是 `ui`，不是 `ask.source`**。答复的发出者是人，不是原来那个系统。
   若沿用 `ask.source`（例如 `webhook:mes`），Policy 会按「MES 机器人来源」判强度 ——
   那条通道规定机器人永远拿不到 explicit，于是人的明确指派被降级成 inferred，还要再过一道
   接单模式闸门（默认 `observe` 直接不接）。事件仍落在**原话题**上（`threads` 用 ask 的 threadKey），
   上下文不丢。
3. **落库同步、投递异步**。`ask()` 从引擎的 `atomic()` 里被间接调用，await 会拉长事务。
   顺序必须是「先落库再投递」：反过来的话，进程崩在两者之间会「人看到问题、库里没记录」，
   之后谁也答不了，而事件还挂在队列里等着被重复问。
4. **CAS 答复 + 失败回滚**。`markAnswered` 是条件更新（`WHERE status IN ('pending','delivered')`），
   两个人同时答只有一条生效，第二次返回 `duplicate` 当成功处理（人重复点击不该报错）。
   而 `engine.receive` 抛错或返回 `filtered` 时必须 `revertAnswered` —— 否则「人以为处理了、
   实际没派」，比直接报错更糟。

### 四处写测试时暴露的真问题

1. **预算计数被 `supersede` 吃掉了（真 bug）**。原实现先 `supersedeOpen` 再 `countByThread`，
   而计数不数 superseded —— 于是历史恒为 0/1，防骚扰上限永远用不满，同一件事每来一条消息
   就问人一次。改成**先计数、再 supersede**，且计数改为数**全部历史**（被替代的那条当时
   也投递过、人也看到过，算一次）。
2. **emoji 没归一化 → 「不用了👌」识别不出跳过**。跳过词表是整串精确匹配，emoji 留在串尾
   就永远匹配不上；于是既不跳过也不指派，事情原地踏步。归一化里补了 emoji / 变体选择符 /
   ZWJ 的清洗。
3. **一句里点到两个人不能猜**。「不用问张三了，让李四写」里两个候选名都在：取先出现的
   会派给张三（正好反了），取后出现的这次对、下次不一定。改成命中多个不同的人就落 `text`，
   让人再说一次。
4. **老库补表要真的验，不能只看代码**。用「只有 5 张表 + 已补 owner 列」的老库跑
   `ensureTicketSchema`：`dasep_ticket_ask` 建出来了、两个索引都在、二次 ensure 返回 `false`（幂等）。
   顺带把 `SqliteTicketRepositories` 的手写 DDL 数组换成遍历 `TICKET_SCHEMA_TABLES` ——
   两处各写一份迟早漏一张，而漏了不报错，只在第一次写那张表时 `no such table`。
   （验证脚本第一版用 `prepare().run()` 模拟 `IAppDb.exec`，索引没建出来 —— 真实实现无参数时
   走 `DatabaseSync.exec(sql)`，多语句才对。这类「用错的模拟验证错的结论」要警惕。）

### 群聊展示：只剥机器块，不画卡片

问询消息正文是「人可读在前、`<ticket-ask>{json}</ticket-ask>` 在后」。前端只做一件事：
把这个块剥掉（与 `<reasoning>` 同款「正文内嵌标记」约定）。**没做答复按钮**，因为按钮要接
RPC，而 RPC 要等引擎真正被创建（第 7 步）—— 现在画一个点不动的按钮比不画更糟。
正文里已经写清怎么回（序号 / 姓名 / 「跳过」），第 7 步把群聊消息接成 Trigger 之后就能用。

### 验证结果

- `tests/ticket-ask.test.ts` **40/40**
- 六套合计 **171/171**（digital-employees 27 + ticket-core 25 + ticket-policy 27 + ticket-executor 19 + ticket-assessor 33 + ticket-ask 40）
- 模块后端 `tsc` 0 错；模块前端 `tsc` 仅既有 `chainEntries.ts` TS6133；模块前端 vite build + 壳 vite build 产物已刷新
- **主程序零改动**：本轮只新增模块内 4 个文件（纯逻辑 / 仓储 / 装配 / 测试）+ `ticket-schema.ts` 加表 +
  `ticket-sql-repo.ts` 改遍历 + `TeamChat.tsx` 剥标记；工作台 / 新建任务 / 普通对话链路一行未动

### 还没接的（第 7 步）

`createTicketAskService` 需要三样外部件才能「通电」：真 Engine（第 7 步装配时创建）、
`deliverers`（群聊要 `teamIdOf` + `chat.send`，IM 要 `routeOf` + `enqueueOutbox`）、
以及 RPC 入口（`ticketAskPending` / `ticketAskAnswer`）。三样都在第 7 步的运行时装配里落地，
届时「人在群里看到问题 → 回一句 → 建单派工」才真正闭环。

---

## 17. 第 7 步落地：来源层 + 位点持久化（已完成）

### 落位（全部在数字员工模块内）

| 文件 | 职责 |
|---|---|
| `backend/src/domain/ticket-source.ts` | **纯逻辑**：归一化 → `Trigger`、确定性 id、位点编解码、四个来源适配器、来源开关（`SourceScope`） |
| `backend/src/db/ticket-cursor-store.ts` | **同步仓储**（表 `dasep_ticket_cursor`）：只许前进的水位、清除坏值 |
| `backend/src/db/ticket-schema.ts` | 加第 7 张表（来源位点），进 `TICKET_SCHEMA_TABLES` 统一清单 |
| `backend/src/ticket-source-ports.ts` | **装配**：`ingest()` = 校验 → 位点闸门 → 进引擎 → 推水位 → 立即评估 |
| `tests/ticket-source.test.ts` | 32 例（位点 3 + 归一化 5 + 适配器 7 + 闸门 9 + 来源开关 3 + 端到端 5） |

### 这一层只做四件事

1. **归一化**：群聊 / IM / webhook / 界面四种形状 → 同一个 `Trigger`。
2. **确定性 id**：`Trigger.id = <source>:<eventId>`。**这是重放安全的唯一支点** ——
   `Intake.receive` 按 id 去重，所以同一条外部事件重投多少次都只进一次。用 UUID 就没有这个性质：
   重启后重投会变成「新事件」，同一台设备的事会被派两遍。
3. **话题逻辑标识**：`ThreadRef` 由来源定（群聊 = 团队、IM = 外部会话、webhook = 设备/单据）。
   `webhook:mes` + `line3` → `webhook:mes:line3`，`threadRefOf` 按首个冒号切分正好往返一致。
4. **位点**：`<ISO>#<12 位序号>`，定宽 ⇒ **字典序 = 时间序**，SQL 里一条 `WHERE excluded.cursor > cursor`
   就能表达「只许前进」。

### 位点挡的不是重复，是这两件事

| 场景 | 不去重的后果 |
|---|---|
| **首连积压**：第一次接某个 feed，对方把历史几千条全推过来 | 逐条评估（每条一次模型调用），瞬间建出一堆过时工单。用 `floors` 给一个「从这之后才算新事」的地板 |
| **乱序回灌**：webhook 重试带来比已处理事件更旧的推送 | 老告警作为新输入追加到正在跑的工单上（`Trigger.at` 更早，worker 看到的时间线倒退） |

重复本身由确定性 id 吸收（`repo.triggers.get(id)`），位点只是**把工作挡在门外**，不是去重的真源。

### 五条设计决定（每条都有明确的错法）

1. **先进库、后推水位**。两种顺序的失败后果不对称：先推水位后进库，崩在中间 = 事件永久丢失
   （水位已越过它，重投被判陈旧）；先进库后推水位，崩在中间 = 重投命中同 id → `duplicate`，无害。
   宁可「至少一次」，绝不为了「恰好一次」冒丢事件的风险。
2. **`filtered` 也推水位**。被来源开关拦下的事件**也存进了库**（带 `filtered` 去向 + 拒绝原因），
   重投一次只会得到 `duplicate` —— 留住水位换不来「开关打开后自动补处理」，反而让后续事件反复撞历史。
   真要补处理走 `engine.reevaluate`（人从面板发起）。
3. **位点按话题分桶，只有推送型 feed 需要**。一个 feed 里混着多条产线，共用一个水位的话，
   3 号线推了新事件就把 5 号线还没到的旧事件全判成陈旧。而群聊/IM 是实时流，
   用位点会误杀同一毫秒的第二条消息（`chat` / `im` 一律不写水位）。
4. **`chat` 单独一行准入，不复用 `im`**。两者的**名单来源不同**：`chat` 是团队花名册里的 `user:<uuid>`，
   `im` 是外部平台身份经 `dasep_im_user` 映射后的 `user:<uuid>`。混用会让 `revalidate` 拿错名单 ——
   表现为「群里还有这个人、工单却说授权失效」。
5. **群里点了几个人就出几条事件**（`chatSourceEvents`，id 带 `@employeeId` 确定性后缀）。
   工单的 owner 是**单个**员工（`owner_employee_id` 一列），一张单两个执行人会让
   「谁汇报 ready」失去唯一性。与任务板「每被 @ 员工 1 任务」同口径。

### 四处写测试时暴露的真问题

- **员工发言被当成「按人分发」**：`addressedEmployeeIds` 传进来时不看 `senderKind`，
  于是员工发的消息也带上 `meta.employeeId` → 判定层跳过打分，派给刚说话的那个员工自己。
  群里员工互相 @ 会形成唤醒环。改成非 `human` 一律不按人分发。
- **10 位 epoch 被当毫秒**：`new Date(1793512800)` = 1970-01-21，而且**不报错**。
  数字要自己判量纲（`< 1e12` 当秒），字符串才按位数正则。
- **同一条重投被报成「陈旧」**：水位比较用的是「不新于」，重投与历史积压落进同一个 `stale`。
  运维分不清「对方在重投刚才那条」（正常）和「对方在灌三天前的积压」（要查）。
  加一个 `storedTrigger` 探针（`repo.triggers.get(id)`）**只用来给结论起名**，闸门仍然前移。
- **坏位点会把整条 feed 静默钉死**：手工改库留下 `坏值` 后，SQL 的单调守卫
  （`'2026-…' > '坏值'` 为假）让水位再也不前进，且没有任何报错。改成检测到不可解析就 `forget` 掉。

### 为什么这一轮**没有**把引擎接上（重要）

第 6 节末尾原写「引擎在第 7 步的运行时装配里落地」。实现到这里停下来，理由是**接线会立刻产生重复劳动**：

- 现在群聊 `@员工` 已经有一条成熟链路（`parseMentions` → 落板 1 任务 → claim → 定向投喂）。
- 工单判定里 `explicit` **不受接单模式约束**（人已决定，`observe` 也接）。
- 两条同时开 ⇒ 一句「@张三 看下」= 一张工单 + 一个任务板任务 + 两个员工会话，各干一遍。

所以本步只交付「事件 → Trigger → 位点 → 引擎」这条链的**零件**（引擎侧已可整体验证，
`tests/ticket-source.test.ts` F 组用的就是真 Engine + 真 Policy + 真判定）。真正的流量切换留给第 10 步，
届时必须先明确一件事：**「@员工」到底走任务板还是走工单**（二选一，不能并行）。
在那之前工单层保持「零件齐全、未通电」，主程序与现有派活链路一行未动。

### 验证结果

- `tests/ticket-source.test.ts` **32/32**
- 七套合计 **203/203**（27 + 25 + 27 + 19 + 33 + 40 + 32）
- 模块后端 `tsc` 0 错；老库实测：自动补出 `dasep_ticket_cursor`（5 列），二次 `ensure` 返回 `false`（幂等）
- **主程序零改动**：本轮只新增模块内 3 个文件 + `ticket-schema.ts` 加表 + `ticket-policy.ts` 加 `chat` 准入行
  （＋修 `ticket-assessor.ts` 一处注释被挤到同一行的排版）；`dasep-desktop` / `dasep-storage` / `dasep-common`
  与新建任务、普通对话链路一行未动

### 还没接的（第 8–9 步）

- **第 8 步**：Subscription 通路 + 三条硬断言（Mandate 不可变、ended 禁止新建 Assignment、回流不提升授权等级）。
- **第 9 步**：Watchdog 挂 supervisor 的 60 秒 tick，粒度下沉到 Assignment Report，顺带把
  `createTicketAskService(...).sweep()` 的过期收尸挂上。
- 运行时装配（引擎单例 + RPC `ticketIngest` / `ticketAskPending` / `ticketAskAnswer` + 看门狗）一并放到
  第 9 步末尾或第 10 步开头，仍然在 `try/catch` 里 fail-open（工单层挂掉不能拖垮数字员工模块）。

---

## 18. 第 8 步落地：Subscription 通路 + 三条硬断言（已完成）

### 落位

| 文件 | 位置 | 职责 |
|---|---|---|
| `domain/ticket-subscription.ts` | 模块内 | **纯判定**：强度偏序、Mandate 指纹、`judgeFollow`（五种回流动作）、`canStartAssignment` |
| `ticket-subscription-ports.ts` | 模块内 | **装配**：Engine 六个入口 → 判定 → 执行 → 指纹复核 |
| `db/ticket-schema.ts` | 模块内 | 加 `TICKET_MANDATE_GUARD_SQL`（DB 触发器），`ensure` 末尾无条件补建 |
| `db/ticket-sql-repo.ts` | 模块内 | 写前比对指纹；UPSERT 不再更新 `mandate` 列；`saveAssignments` 按旧 id 集合拒绝新增 |
| `tests/ticket-subscription.test.ts` | `tests/` | 28 例（强度/指纹 4 + 判定 7 + 派工断言 2 + 装配 9 + 仓储/DB 6） |

### 三条断言：每条都有**三道**防线

只做一层等于没做。三层各自的失效场景不同：

| 断言 | ① 纯逻辑 | ② 仓储 | ③ 数据库 |
|---|---|---|---|
| **Mandate 不可变** | `mandateFingerprint`（键序无关，避免假警报） | 写前比对，错误带「哪张单、从什么变成什么」；UPSERT 里 `mandate = dasep_ticket.mandate` | `BEFORE UPDATE OF mandate` 触发器 `RAISE(ABORT)` |
| **ended 不得新建派工** | `canStartAssignment` | `saveAssignments` 按**库里旧 id 集合**比对新增 | 无（跨行不变量，DB 表达不了） |
| **回流不得提升授权** | `judgeFollow.attach` → 强度截到上限 + `downgraded` | 调用前后指纹比对，变了就是缺陷 | 同上（同一份保证） |

第 ③ 层存在的理由不是「不信任第 ② 层」，而是**运维手改库与迁移脚本根本不会经过第 ② 层**。第 ② 层存在的理由是第 ③ 层只会报 SQLite 的 RAISE 文本（没有工单 id、没有前后值），排障时等于没有信息。

### 「消息照进、权限不涨」——断言 ③ 的正确形态

最直觉的实现是「回流消息强度高于原授权就拒绝」。那是错的：拒绝等于把「人在工单话题里补的一句话」直接丢了。

正确做法是从**结构上**不让外来强度参与授权：上游 `engine.attach(ticketId, triggerId, note)` 根本不接受 strength 参数，强度只来自 accept 那一刻的 `Policy.gate`。所以这一层做的是**显式化**而不是拦截：`judgeFollow` 算出「这条事件想用多强的授权」，截到 `mandate.strength`，越权部分记 `downgraded` 进审计。

这样将来若有人给 `attach` 加上「按事件强度提权」，`downgraded` 计数会立刻上升，而不是等权限扩散出去才被发现。

### 写测试时暴露的四个真问题

1. **同话题的事件不能 attach**。上游 `tickets.attachable` → `leftToWorkers` 会抛：
   *"This message reached ticket X on its thread: its worker decides whether it belongs there"*。
   我第一版把它当成「回流」来测（人在同一话题补一句），实际那条路走的是 fan-out 直达，
   根本不需要 attach。真正的 attach 场景是**跨话题路由**（5 号线的消息送给 3 号线的工单）。
   区分这两条路很重要：它们的失败模式不同——fan-out 是「worker 决定」，attach 是「路由决定」。
2. **人被叫停的工单不会被任何消息唤醒**（`wake` 里 `ended.by === 'human'` 直接 return）。
   我原以为「人的消息总能唤醒」，实际上叫停是**撤销授权**，不是暂停。只有被 executor 结束的工单能续命。
3. **`ticketStage` 没有 `done`**，只有 `person / working / idle / ended`。收尾一律 `ended`
   （这条在记忆里也有，这次是测试把它又踩了一遍）。
4. **`JSON.stringify` 不能当指纹**：同一份授权换个构造顺序就变成「变了」。
   改成递归键排序序列化；测试里同时钉住「`JSON.stringify` 会给出不同结果」这件事，
   说明为什么不能用它（避免后人「简化」回去）。

### 公共库提取：哪两个，为什么是它们

用户要求「公共的、后期可重用的代码提到公共库」。按「**与业务名词无关的纯函数**」这条线筛，只有两个够格：

| 新文件 | 提取理由 | 为什么不是别的 |
|---|---|---|
| `dasep-common/src/utils/text-normalize.ts` | 同一段归一化在 `ticket-assessor.ts` 与 `ticket-ask.ts` 各写了一份，而且 emoji 正则范围**不一致**（一处 `1F000-1FAFF`，一处 `1F300-1FAFF`）。同一句话在两个入口得到不同结论，是确定会发生的 bug | 不是「顺手抽个工具」：先有重复，才有提取 |
| `dasep-common/src/utils/iso-time.ts` | 接外部系统的时间字段（MES 10 位秒、JS 13 位毫秒、GitHub 整秒 ISO）是所有 webhook 集成的公共前置步骤 | `new Date(1793512800)` 得到 1970 且**不报错**，这个坑与工单无关 |

**没提的**：`STRENGTH_RANK`、`mandateFingerprint`、`judgeFollow`。它们是工单领域语义，
放进公共库会让 `@dasep-ai/common` 开始承载业务概念，之后每次领域调整都要动公共包 ——
公共库的门槛应该是「换一个业务还用得上」，不是「代码看起来通用」。

两个新文件都是零依赖纯函数，`index.browser.ts` 也导出 `utils/*`，所以浏览器端在类型与体积上
都无影响（纯函数，无 `node:*`）。合并 `EMOJI_RE` 时取**并集**而不是挑一个：窄一点会让
「不用了👌」匹配不上跳过词表，代价是「事情原地踏步」。

### 验证结果

- `tests/ticket-subscription.test.ts` **28/28**
- 八套合计 **231/231**（27 + 25 + 27 + 19 + 33 + 40 + 32 + 28）
- 模块后端 `tsc` 0 错；模块前端只剩既有的 `chainEntries.ts` TS6133；壳 `tsc` 同样只有它
- 老库实测：`ensure` 自动补建 `trg_dasep_ticket_mandate_immutable`，二次 `ensure` 返回 `false`（幂等）
- 触发器计入 `changed` 会怎样：`ensure` 永远返回 true，调用方的「是否迁移过」判断失效 —— 所以单独 exec、不计入
- **主程序零改动**：`dasep-desktop` / `dasep-storage` 未动；`dasep-common` 只新增 2 个纯函数文件 + 1 行 barrel 导出

### 还没接的（第 9–10 步）

- **第 9 步**：Watchdog 挂 supervisor 的 60 秒 tick，粒度下沉到 Assignment Report；
  顺带把 `createTicketAskService(...).sweep()` 的过期收尸挂上。
- 运行时装配（引擎单例 + RPC `ticketIngest` / `ticketAskPending` / `ticketAskAnswer` + 看门狗）
  放到第 9 步末尾或第 10 步开头，仍在 `try/catch` 里 fail-open。
- 工单层依旧是「零件齐全、未通电」：`createTicketSubscriptions` 已有完整测试，但还没有
  RPC 入口调用它 —— 谁也没有在生产里触发过一次回流。

---

## 19. 第 9 步落地：看门狗挂 60s tick + 问询收尸（已完成）

### 落位（全部在数字员工模块内）

| 文件 | 职责 |
|---|---|
| `backend/src/domain/ticket-watchdog.ts` | **纯判定**：`judgeTicket(ticket, { now, options, lastActionAt })` → `ok / nudge / askStatus / retry / handOver / stuck` |
| `backend/src/ticket-watchdog-ports.ts` | **装配**：`tick()` = 收尸 → 逐张判定 → 落到引擎（`note` / `requestStatus` / `report`+`retryTicket` / `report`+`question`） |
| `backend/src/ticket-runtime.ts` | **60s tick 接缝**：`registerTicketTick` / `runTicketTick`，未装配时返回 `false`（空转） |
| `backend/src/index.ts`（改） | supervisor tick 末尾加一个独立的 `try/catch` 调 `runTicketTick()` |
| `tests/ticket-watchdog.test.ts` | 40 例（纯判定 22 + 装配 10 + 真后端 2 + 引擎语义 2 + 接缝 3 + 阈值自检 1） |

### 判据只有一句：距「上次有动静」多久

不看「跑了多久」，也不自己记时 —— **每轮重算 `now - max(startedAt, report.at, deliveredAt, idleAt)`**。
这样宿主重启、进程换了、tick 漏了几轮，判定都不会漂。状态全在库里，进程内只留一个
「上次催过没有」用于冷却，它丢了最坏是多催一次。

### 三级阶梯，每级都有明确的反面

| 静默时长 | 动作 | 为什么不是别的 |
|---|---|---|
| ≥ `silentMs`（10 分钟） | `note` 一句，正文带 `[TICKET_REPORT]` 写法 | 只是提醒，不动状态；催早了会打断正在跑的长任务 |
| ≥ `stuckMs`（20 分钟） | `report(failed)` → `retryTicket` | 顺序反了会抛「只能重试 failed/blocked」；先报 failed 才让它可重试 |
| 派工 ≥ `queueMs`（5 分钟）没启动 | 直接转人工（**不重试**） | `start` 是同步入队，5 分钟还没 `assignmentStarted` 是系统性故障，重试同一个 bug 没意义 |
| 连续 `maxAttempts`（3）次无进展 | 转人工：`report(failed)` + `question` | `attention` 只由 `report.question` 产生，挂问题才是「等人答」；不挂问题只是一条没人看的失败记录 |

### 最重要的那条边界：人该动的一律不碰

`ticketStage() === 'person'`（待投递修复 / 待答 / 待验收 / blocked / failed 等人）直接返回
`ok`，一个字都不改。**替人自动收尾比卡住危险得多**：卡住会被看见，自动收尾是静默丢活。
`C4` 用「blocked 放置三天」钉住这条：`acted === 0` 且 `ended === undefined`。

顺带也钉住了 `ready` 的语义：`ready` 在无 followed Threads 时**立刻收尾**，工单从扫描范围里消失 ——
所以「待验收」这条态在测试里必须用 `blocked` 造（`C4`/`C8` 第一版就是这么写错的）。

### 两个「催了要有效」的细节

1. **催办不重置静默计时**。只 `note` 不汇报的员工，静默会继续累积到 `stuckMs` 然后判失败；
   若催办也算「有动静」，一个永远不回话的派工会被无限催下去（`A15`）。
   真正的重置来自执行器回调 `inputsDelivered`（`deliveredAt`）—— 那才说明话真的进了会话。
2. **冷却只防刷屏，不参与判定**。`cooldownMs` 10 分钟：60s 一轮的 tick 不会每轮催一遍，
   但到了 `stuckMs` 照样升级（`A14`/`A15`）。

### `stuck`：诚实地承认「看门狗动不了」

latest assignment 已 `ended`、工单却还没结束 —— 上游正常路径不会产生（`retry` 在同一次 `atomic`
里先结束旧派工再建新的），真出现说明有人绕开引擎直接写了库。此时 `report` 会因
`assignmentEnded` 抛错，**什么都做不了**。所以单独给一个 `stuck` 结论：进 `result.stuck`、
一小时一条 warn（`C9`），不假装已处理。

### 为什么用「模块级接缝」而不是 ctx 服务

tick 闭包在 `apply()` 里，运行时在第 10 步装配；两者都是进程内单例，而工单层必须 fail-open。
把运行时塞进 cordis 当可选服务会引入「晚到 + 时序」问题（第 9 条记忆里踩过），
`ticket-runtime.ts` 只存一个「有没有人注册」的布尔，最简单也最难出错。

**本轮它一直是未注册状态**：`runTicketTick()` 返回 `false`，tick 空转，主程序零影响。
第 10 步装配完调一次 `registerTicketTick(() => runtime.tick())` 即通电，不必再改 tick 结构。

### 验证结果

- `tests/ticket-watchdog.test.ts` **40/40**
- 九套合计 **271/271**（27 + 25 + 27 + 19 + 33 + 40 + 32 + 28 + 40）
- 模块后端 `tsc` 0 错；`dist/ticket-runtime.js` 实测 `ticketTickRegistered()=false` → `runTicketTick()=false`
- **主程序零改动**：`dasep-desktop` / `dasep-storage` / `dasep-common` 本轮一行未动；
  `index.ts` 只加了一个 import + 一个 `try/catch` 调用（未注册时空转）

### 还没接的（第 10 步 —— **已于 §20 全部接完**）

- 引擎单例装配（`SqliteTicketRepositories` + `Policy` + `Assessor` + `Executor` + `Ask` + `Source`），
  以及 RPC 入口（`ticketIngest` / `ticketAskPending` / `ticketAskAnswer` / `ticketSurvey`）。
- 流量切换前的那个决定仍然没做：**「@员工」走任务板还是走工单**（二选一）。
- 看门狗阈值暂为代码默认（`DEFAULT_WATCHDOG_OPTIONS`），未接 `config.yml`；装配时若要可配，
  从 `getEmployeeModuleSettings().ticket` 读即可，`createTicketWatchdog({ options })` 已留好口子。

> 装配与四个 RPC 已在第 10 步完成（§20）；「@员工 走哪条」与「回合汇报回写」仍未接。

---

## 20. 第 10 步落地：运行时装配 + 四个 RPC（已完成，默认不出流量）

前九步解决的是「零件对不对」，这一步只解决一件事：**谁跟谁插在一起**。
装配层刻意不含任何业务判断 —— 准入在 `ticket-policy`、判定在 `ticket-assessor`、
执行在 `ticket-executor`、巡检在 `ticket-watchdog`。所以这里出问题，只有两种可能：
接错了，或者策略快照是旧的。

### 落位（全部在数字员工模块内）

| 文件 | 职责 |
|---|---|
| `backend/src/ticket-service.ts`（新） | 装配：三条独立连接（仓储 / 问询 / 位点）+ 六个 port + 平台级策略 + 群聊 Outbox + `tick()` |
| `backend/src/employee-rpc.ts`（改） | 四个方法 `ticketIngest` / `ticketAskPending` / `ticketAskAnswer` / `ticketSurvey` + 方法名常量 + `requireTicketService` |
| `backend/src/index.ts`（改） | 装配块（`try/catch` fail-open）+ `registerTicketTick(() => …tick())` + dispose 里摘 tick / 关连接 |
| `tests/ticket-service.test.ts` | **15 例**（默认不接 5 + 显式指派与总闸 3 + 问询 2 + tick/回写 2 + 策略刷新 2 + 订阅 1） |

### 默认不出流量：两道保险，各自独立

1. **设置默认保守**：`acceptMode: 'observe'` + `enabledRules: []` ⇒ 任何 `inferred` 都接不了
   （`admitsInferred` 对空规则返回 false，`evals.decide` 直接落 `ignore`）。
2. **`@员工` 流量本轮没接**：那条链路仍走任务板（§19 的取舍未做）。于是 `explicit` 也没有来源 ——
   除了 RPC 显式推的 `ui` 事件与未来的 IM 点名。

`A2` 钉住第 1 条：默认设置下推一条真实 MES 告警，`received: 'stored'`（来源层照收）但
`tickets()` 为空。`A3` 钉住反向：`auto` + `['mes-alarm']` 下同一条告警**真的建单并派人**。
两端都测，是因为只测一端会让另一端的灾难一路绿灯（默认乱接活 / 打开了也不动）。

### 一条事件走完全程（`A3` 的路径）

```
webhook:mes/alarm-1
  → 准入行 webhook（家族回退，receiveAll: true）
  → 未点名 + 非名单内 → unlistedUnaddressed: inferred
  → gate: admissible（acceptMode=auto）
  → Engine.receive → 'stored' → evaluateDue → assessor.request
  → assessCandidate：命中规则 mes-alarm（跳过 noRuleMatched）
  → 打分定人（池里 1 人 → 直接 accept）
  → Engine.decide(accept) → 建单 → owners.setOwner(emp-1)
  → Executor.start → openTaskChat + sendTaskChat（任务会话里把工单说清楚）
```

`A4` 再钉重放：同 `eventId` 重投返回 `duplicate`，不会建第二张单（`Trigger.id` 确定性）。

### Policy 的粒度：对上游模型的一处适配（**已知限制**）

上游 core 的 `policy: () => Policy` **没有参数** —— 一个引擎一份策略。而 DASEP 的事实里带
「员工在岗 / 团队名单」。严格照搬的结论是「一个员工一个引擎」，但：

- `repo` 是共享的（同一张 `dasep_ticket`）；
- `evaluateDue()` 是**全量**的（扫所有活跃话题）；
- 多引擎共享一张表 ⇒ 互相把 Eval 判成 `policyChanged` 重排，轻则空转重则死循环。

所以这里造**一份平台级策略**：

| 事实 | 取值 | 理由 |
|---|---|---|
| `employee.active` | 恒 `true` | 在岗判定下移到候选池（`buildCandidatePool` 已过滤 `status==='active'`）与执行器（未指派 → 不派人，fail-closed） |
| `membership[source]` | 所有团队真人成员**并集** | 数据层已保证「只有团队成员能往该团队聊天室发言」，并集不放宽实际可达范围，但让策略与线程解耦 |
| `acceptMode` | 模块默认（**不含** `byEmployee` 覆盖） | 员工级覆盖需要「按 owner 取策略」，等上游支持 |

代价要明确：**`employeeModule.ticket.byEmployee` 目前不影响 inferred 接单模式**。
要改某个员工的自治档，现阶段只能改模块默认或团队档。这条写进限制，不假装支持。

### Outbox：回执真的发出去，而且不落库

`Outbox.send` 是同步幂等接口（同 id 只留第一条），而投递是异步的。实现：
立即登记 `pending` → 后台 `chatStore.send` → 成功改 `sent` / 失败改 `dropped`（记日志）。

**为什么不落库**：回执的价值只在「这一轮」—— 重启后人和员工都换了上下文，
补发一条三天前的「收到」比不发更糟。持久可见性由工单表 + 面板承担（`ticketSurvey`）。

`chat` 来源的 `channel.address` 自带 `teamId`；其它来源（webhook / im）解析不出团队 →
直接 `dropped`，**不猜团队**（投错群比不投更糟）。

### `tick()` 的形状：一行顺序，三件事

```ts
await refreshPolicy()   // ① 先刷策略：设置改了，这一轮就按新策略判
engine.evaluateDue()    // ② 评估到期 + 启动排队中的 Eval
return watchdog.tick()  // ③ 巡检（内部先 sweepAsks 收尸过期问询）
```

它是 **async** 的，而 `runTicketTick()` 的契约是同步的。所以注册时自己接住异常：

```ts
registerTicketTick(() => {
  void running.tick().catch((err) => log().warn(`工单巡检本轮失败：${String(err)}`, …))
})
```

这样「工单层挂了」不会变成 unhandledRejection 把进程带走，也不会污染 supervisor 的
SLA / 容错闭环（它们在同一个 60s tick 的前半段）。

### RPC 契约

| 方法 | 入参 | 出参 | 失败语义 |
|---|---|---|---|
| `employee/ticketIngest` | `source` / `eventId` / `threadId` / `actorId` / `text` / `human?` / `addressed?` / `teamId?` / `employeeId?` / `at?` | `IngestResult`（`stored` / `duplicate` / `filtered` / `stale` / `rejected` / `failed`） | 字段缺失 → 抛（`source`/`eventId`/`threadId`/`actorId` 必填） |
| `employee/ticketAskPending` | `threadKey?` | `AskRecord[]` | 未装配 → 抛「工单运行时未装配」 |
| `employee/ticketAskAnswer` | `askId` / `raw` / `by?` | `TicketAnswerResult`（`ok` / `duplicate` / `skipped` / `reason`） | 未知 id → `ok:false, reason:'notFound'`（不抛） |
| `employee/ticketSurvey` | — | `{ policyVersion, survey, tickets }` | 只读，不触发任何动作 |

`ticketIngest` 与 `ticketAskAnswer` 都**先 `await refreshPolicy()` 再动作**：策略快照是同步判定用的，
启动时是「暂停」的保守策略；不刷新就摄取，事件会被判 `paused` 静默忽略 —— 表面上看不出任何异常。

`ticketSurvey` 带 `policyVersion` 是为了排查「改了设置为什么没生效」：对比版本号一眼能看出
快照是不是旧的。

### 验证结果

- `tests/ticket-service.test.ts` **15/15**
- 九套合计 **259/259**（policy 27 + core 25 + executor 19 + assessor 33 + ask 40 + source 32 + subscription 28 + watchdog 40 + service 15）
- 模块后端 `tsc` 0 错（`dist/ticket-service.js` 已产出，测试直接 import 它）
- `git status` 复核：`dasep-desktop` / `dasep-storage` / `host` **零改动**；
  改动只有 `dasep-modules/dasep-employee` + `dasep-common`（第 8 步的两个纯函数）+ `tests/` + 本文档

### 还没做的（第 11 步以后）

1. **`@员工` 流量切换**（二选一：任务板 / 工单）。这是唯一还没做的产品决定，也是「工单层
   真正有流量」的前提。
2. **回合汇报回写接线**。`reportTurnToTicket(executor, sessionId, rawText)` 已就绪、
   `service.reportTurn` 已暴露，但**员工回合结束时还没有人调用它** —— 也就是说工单派下去的活，
   员工干完了引擎收不到 `[TICKET_REPORT]`，看门狗会把它们逐级催到转人工。
   这一步要挂 `assistant-stream`（记忆里的坑：必须挂**插件自身 ctx** + `{global:true}`），
   并且只对「工单派工的会话」生效（`sessionId` → ticket 映射由 `TicketExecutor` 内部持有）。
   在接通之前，工单层只能用于「建单 / 问询 / 面板」这三件事，不能真的指望它闭环。
3. 看门狗阈值仍为代码默认（`DEFAULT_WATCHDOG_OPTIONS`），未接 `config.yml`。
4. 员工级 `acceptMode` 覆盖（`ticket.byEmployee`）未生效（见上文「Policy 的粒度」）。

---

## 21. 路线决定（2026-11-01）：选 A —— 工单先封存，任务板补验收

第 10 步结束时留下的问题不是技术问题，是产品取舍：`@员工` 走任务板还是走工单。
查完代码，事实比选择题更清楚：

| 事实 | 证据 |
|---|---|
| `@员工` 已经全链路通 | `teamChatSend` → `parseMentions` → `create + claim + dispatchTask`，幂等键 `chat-@:<消息id>:<员工id>`；回复经 `flushEmployeeReplyToChat` 回写；SLA 看门狗催办/回收/死信 |
| 任务板缺的只有一样 | **验收**。员工说「做完了」就 `completed`，对不对没人复核、交付物无处可写 |
| 工单层是纯零件 | 全仓 `ticketIngest` **零调用方**；零 UI；回合汇报回写未接（闭环断在最后一段） |

于是选 **A**：工单代码留着不接线，先把任务板缺的那一样补上。理由是成本收益不对称 ——
补验收是给一条**在跑的**链路加一道闸，接工单是把一条能用的链路换到一条最后一公里没修的路上。

### 为什么不是「合并到任务板」

分三层看，只有第三层合不了：

- **执行层**（派工通道 `dispatchTask` / 60s 巡检）——**已经共用**，本来就没分家；
- **展示层**（一个列表）——可以合，但这不叫合并存储，只是把两张表投影成同一种卡片；
- **受理层**（准入判定 / 报告验收 / 来源位点）——合了会两边都变形。

三个硬原因，不是偏好：

1. **装不下**：上游 `Ticket` 是聚合根（`mandate` / `inputs` / `assignments[]` / `attention` /
   `follows` / `delivery` / `ended`）。塞进一张 `dasep_task` 只能当 JSON，表没变少，
   只是把 7 张表压成 JSON 列，三道防线（纯逻辑 / 仓储 / DB 触发器）全退化成应用层自觉。
2. **状态机对不上**：`dasep_task.status` 有 `CHECK (status IN ('pending','in_progress','completed'))`，
   SQLite 放宽 CHECK 要重建表（外键 + 索引）。而工单需要「等答复」「待验收」两个态，任务板一个都没有。
3. **语义会打架**：`completed` 到底指「干完了」还是「验收过了」？一张表里两个意思，迟早有人读错。

### 落地（全部在模块内，主程序零改动）

**5 个列，不加第 4 种 status**：`review_state / submitted_at / reviewed_at / reviewed_by / review_note`。

沿用 `cancelled_at` 的思路 —— 验收态是**叠在执行态上的一层标注**，不是新状态：

```
status='in_progress' && review_state='submitted'  → 待验收（等人点头，SLA 不催）
status='completed'   && review_state='accepted'    → 验收通过完结
status='in_progress' && review_state='rejected'    → 被打回，员工继续改
```

**三个 CAS 方法**（`db/task-board-store.ts`）：`submit` / `acceptReview` / `rejectReview`。

四个容易做错、因此刻意写死的点：

| 决定 | 为什么 |
|---|---|
| `submit` 不动 `status` | 交付时员工还在岗，`completed` 会让「在飞任务数」「SLA 视野」「停用前置校验」全部读错 |
| `rejectReview` **刷新 `claimed_at`** | 责任时钟从打回这一刻重算。否则跑了两小时的任务打回后立刻被判 overdue —— SLA 不知道中间「等人点头」那段不该算在员工头上 |
| `rejectReview` **不动 `retry_count`** | 那是失败重试计数（喂给死信判定）。返工是正常循环，混进去会让「改了三版」直接进死信 |
| **交付不解锁下游，验收通过才解锁** | 上游没验收就开下游，串行链的形状就没了（`unblockDependents` 只在 accept 后调用） |

**看门狗必须跳过待验收**（`listInProgressForSla` 加 `AND (review_state IS NULL OR review_state = 'rejected')`）：
待验收时 `status` 仍是 `in_progress`，不改查询就会被判 stale，然后 60s 后去催一个**早已交付**的员工。
`rejected` 要留在视野里 —— 返工中的活卡住了，同样需要人知道。

**收尾动作只写一份**（新文件 `employee-task-settle.ts`）：交付播报 / 验收播报 / 依赖解锁。
员工侧（`task_complete` 工具）与真人侧（`taskReview` RPC）都调它。复制两份的最坏结果是
「员工打勾会解锁下游、人点通过不会」这种只在特定路径下暴露的裂缝。

**默认开 + 72h 兜底**：`task.reviewMode: 'on'`、`task.autoAcceptHours: 72`。

- 默认开是因为这就是本功能的意义；嫌麻烦改 `off` 就完全回到旧行为（打勾即完成）。
- 兜底是因为验收是**人的动作**，人一忙就忘。没有兜底时任务永久挂在待验收，看板越堆越多，
  最后没人再看它。自动通过留痕 `reviewed_by='system:timeout'` —— 面板上能与人工点头区分，
  不假装是真人验的。
- 配置写错一律**留在安全侧**：只有字面 `'off'` 才关验收；`-1` 这类越界小时数回落默认 72，
  而不是被 clamp 成 0（那等于把兜底悄悄关掉）。

### 入口

| 层 | 新增 |
|---|---|
| store | `submit` / `acceptReview` / `rejectReview` / `listPendingReview` |
| RPC | `employee/taskPendingReview`、`employee/taskReview`（`decision: accept \| reject`） |
| 前端 | 任务板状态徽标「待验收」（描边，与「已完成」实底区分）+ 行内「通过 / 打回」 |
| 工具 | `task_complete` 语义改为**交付**（描述、回执文案同步改；`task_list_mine` 带 `reviewState` / `reviewNote`） |

打回**必须写原因**：`taskReview` 空原因直接抛；前端用 `prompt` 强制填。原因是员工下一轮
只看得见这句话 —— 让他猜，猜错一轮就是一次白跑；要求人多写十个字是划算的。
打回还会**直投任务会话**（`sendTaskChat`），因为群聊里那句 @ 会被刷走，而员工是在任务会话里干活的。

### 验证

- `tests/task-review.test.ts` **17 例**：三态迁移 / SLA 跳过 / 打回刷新时钟 / 重复交付被拒 /
  依赖只在结算时解锁 / 设置默认与越界 / 老库补列幂等
- 员工侧 **103 例**全绿（含改写的 `employee-task-complete-notify` —— 它原来断言「完成即播报 +
  立即解锁」，现在断言「交付播报 + 待验收 + 验收通过才解锁」，因为契约确实变了）
- 模块后端 `tsc` 0 错；前端 `tsc` 0 错（仅 `dasep-component` 一条既有噪音）
- 前端产物已两级重建（模块 `dist` → 壳 `dist/modules/dasep-employee/`），产物里能 grep 到「待验收」

### 仍未做（不是遗漏，是排期）

1. **工单封存**：代码与 4 个 RPC 保留，不接线、默认零流量。要不要彻底删掉，等「机器来源」
   这件事重新被提起再谈。
2. **Lead 验收工具**：现在只有真人能验收。Lead 作为团队调度者，验收也是它该干的事，
   但那会多一个工具面（还要防「Lead 自己交付自己验收」），先不开。
3. ~~**待验收的角标/筛选**~~（**已完成**，2026-11-01 晚）：侧栏「我」头像右下角有一枚角标，
   有待验收/待派发时变红色数字圆点；任务板有「待验收」「待派发」两个 tab。
   详见 §22 与 `.workbuddy/memory/2026-11-01.md`。

## 22. 派发确认（2026-11-01）：Lead 拆完先等一下人

### 决定

用户口径：**默认就要真人确认，也可以关掉**。也就是 `Lead 的 task_assign` 不再「派发即落地」，
而是「提出草案 → 真人在任务板点头 → 才认领并叫醒执行员工」。

这条闸用的是 2026-10-30 就预留、但一直「零消费者」的三个配置位
（`assign.assignReviewEnabled` / `reviewTimeoutAction` / `reviewTimeoutMinutes`）——
当时设置页特意撤下了它们，理由是「配置骗人」。现在它们背后真的有闸了，才重新露出 UI。

### 状态模型：还是「列」，不是第四种 status

`dasep_task.dispatch_state`（`NULL` / `proposed` / `approved` / `rejected`）：

| 组合 | 含义 |
|---|---|
| `status='pending' && dispatch_state='proposed'` | **待派发**：等真人点头，谁也不能认领 |
| `status='pending' && (NULL 或 'approved')` | 可认领 / 已投喂（NULL = 老路径或关闸派活） |
| `dispatch_state='rejected'` | 草案被否：`status='completed'` + `cancelled_at`（复用叫停终态） |

理由与 `review_state`、`cancelled_at` 完全同构：`status` 的 CHECK 只有三态，放宽要重建表；
而「待批准」在语义上就是 pending 的前置子态 —— 任务确实没开工，只是**现在不许开工**。

### 闸门只有一处：claim

```sql
... WHERE id = ? AND revision = ? AND status = 'pending'
    AND (dispatch_state IS NULL OR dispatch_state = 'approved')
```

外面还有一层「读出来先判 `proposed` 就抛能看懂的错」，两层是故意的：
外层给人看，SQL 那层挡「检查通过后、UPDATE 之前被驳回」的并发窗口。

### 批准 ≠ 开工

`approveDispatch` 只把 `proposed → approved`，`status` 一动不动。开不开工由调用方按
`blockedBy` 判断（`approveAndStart`）：

- 前置全部完成 → `claim` + `mailbox.dispatchTask` → 返回 `'started'`
- 前置没完成 → 只放行，返回 `'approved-waiting'`，群里说清「已批准、等前置」
- 没有负责人（人工建的无主任务）→ 只放行，等被认领

把两件事合并成一步就会出一个必现 bug：串行任务在批准瞬间抢跑，串行链变并行。

### 谁能批：只有真人

Lead 既提议又批准等于没拦。所以 RPC 只有 `employee/taskDispatchReview`（主控端调用），
没有给 Lead 工具。Lead 想改草案只能驳回后重新 `task_assign`（`task_update` 还没做，
见「仍未做」）。

### 驳回是终态

驳回 → `dispatch_state='rejected'` + `status='completed'` + `cancelled_at` + checkpoint
（`stage='dispatch-rejected'`）+ `last_error=原因`，**不碰 `review_*`**（那是验收字段，
混用会让详情页显示成「验收过又被驳回」，而这条任务从来没开工过）。

并且必须播报：驳回是**对着 Lead 说的话**。群里不响一声，它下一轮只会看到「这些任务不见了」，
然后原样重派一遍。

### 三处必须一起改的地方（漏一个都不报错）

1. **解锁钩子**：`unblockDependents` 要跳过 `proposed` 的下游。它在那里 `claim` 是**静默**
   绕过闸 —— 面板上完全看不出来（任务照样 pending，但已经投喂开工了）。
2. **员工看不见草案**：`task_list_mine` 过滤 `proposed`；`task_report` / `task_complete`
   对草案直接回错误文本。否则员工会对着一条动不了的任务反复试。
3. **播报口径**：`task_assign` 群聊播报与工具返回文案都跟着闸改口（「已提出待确认」而不是
   「已派发」）。说了「已派发」而员工没收到，是最容易出来的一种假象。

SLA 看门狗**不用改**：它只扫 `in_progress`，草案是 `pending`，天然进不去。

### 超时：默认不替人拍板

`reviewTimeoutAction` 默认 `escalate` = 什么都不做，一直等人。显式选 `auto-approve` /
`reject` 才在 60s tick 里动作，并留痕 `system:timeout`（不伪装成人工点头）。
`reviewTimeoutMinutes` 越界一律回落默认（不是 clamp）—— clamp 会把笔误的 `0` 夹成 1 分钟，
从「30 分钟后自动放行」静默变成「1 分钟后放行」，等于把闸关掉。

### 不改的地方

@员工、人工在任务板「发布任务」、Lead 意图链都**不经过这道闸**。理由是入口不同：
那些本来就是真人自己发起的动作，再让他确认一遍自己说过的话，只是多一次点击。

### 验证

- `tests/task-dispatch.test.ts` **18 例**：草案不可认领 / 批准只摘闸 / 驳回终态与不污染
  验收字段 / 列表只收 proposed 且按提出时间排 / 批准后无阻塞才开跑 / 前置未完成只放行 /
  解锁钩子跳过未批准下游（含「已批准的照常放行」的反向用例）/ 默认开与「只有字面 false 才关」/
  超时默认 escalate 与越界回落 / 老库补列幂等且老任务保持 NULL
- 员工侧全绿：45（review + digital-employees）+ 12（lead-tools）+ 47（其余）+ 18（本套）= **122 例**
- 模块后端 `tsc` 0 错；前端 `tsc` 0 错（仅 `dasep-component` 一条既有噪音）；
  产物两级重建，壳 `dist/modules/dasep-employee/` 里能 grep 到「待派发」

### 仍未做（有意为之）

1. **Lead 改草案**（`task_update`）：现在只能驳回后重派，taskId 会变、群聊任务卡与
   `blockedBy` 依赖链会断。批准前让 Lead 改标题/说明/换人，才谈得上「Lead 给调整方案」。
2. **求助等待态**（`task_ask` + `waiting`）：执行者发 `teammate_message` 问 Lead 之后，
   任务仍是 `in_progress`，SLA 照常计时 —— 他其实在等人回话，却会被催「请回报进度」。
   要干净就得有「等待态 + 暂停 SLA + 答复后恢复」。

## 23. 两套「确认」不是一件事（2026-11-01）

用户问「员工执行需要确认，是 Lead 自动确认还是等人？跟派发确认是同一个通知吗」——
**不是同一件，也不在同一个地方提示**。这一节把两者钉清楚，并说明为什么现在并进了一枚角标。

### 对照

| | 派发确认（§22） | 执行期授权（本节） |
|---|---|---|
| 时机 | **开工前**：Lead 拆完任务 | **执行中**：员工调某个工具被拦 |
| 语义 | 这活要不要派人 | 这一步要不要允许 |
| 载体 | `dasep_task.dispatch_state='proposed'` | 进程内 `approval-store` 的挂起 ask |
| 谁能点头 | **只有真人**（Lead 没有批准工具） | 真人；低危写文件类 Lead 可代批 |
| 配置 | `assign.assignReviewEnabled`（默认 **true**） | `fault.leadProxyEnabled`（默认 **true**） |
| 超时 | 默认 `escalate` = 一直等 | 30 分钟 → **按拒绝处理**（fail-closed） |
| 原提示位置 | 任务板「待派发」tab + 头像角标 | 任务板「进行中」tab 顶部「⚠ 等待授权」块 |

**Lead 不会自动确认任何一件。** 派发确认这块 Lead 连批准工具都没有（既提议又批准等于没拦）；
执行授权这块 Lead 只能代批 `LOW_RISK_WRITE_TOOLS`（沙箱内写文件），提权 / 命令 / 网络类一律上抛真人。

### 通知为什么必须合并

执行授权原先只挂在「进行中」tab 顶部一块区域里 —— 人不开那个 tab 就永远看不到，
而 ask 只活 30 分钟、超时静默按拒绝处理，员工的任务就**无故失败**（Lead 与真人都不知道）。
它和派发确认、待验收的后果完全同构：人不点头，活儿停在那儿。

所以头像右下角那枚角标现在数三类：

```
角标数字 = 待派发 + 待授权 + 待验收
tooltip 分行说清各几条；点击按流程先后落 tab：dispatch → active（授权块在这里）→ review
```

**没有做成三个角标**：左栏竖向空间该全给员工列表；三个数字并排谁也看不清总数。
tooltip 里分项说明已经足够定位。

### 顺带补的：`task_update`（Lead 原地改草案）

此前「改派/改要求」只有一条路：`task_cancel` + `task_assign`。代价是 taskId 变了
（群聊那张任务卡失去对锚）、`blockedBy` 依赖链断、任务板历史里出现两条互不相干的行。
`task_update` 允许在原地改 `title` / `description` / `ownerId`：

- **只许改 `status='pending'` 的任务**。开工后换人 = 前任还在写文件、后任也去写同一个目录；
  改标题则让负责人手里的说明与任务板对不上。开工后要补要求用 `teammate_message`。
- **改完 `dispatch_state` 一律不动** —— 改草案不等于替真人点头（测试钉住这条）。
- 换人 = 写 `owner_id`，新负责人必须是在职员工（`assertOwnerClaimable`）；不在团队里会自动拉进来。
- 只在**换人**时群聊播报（改标题/说明发生在开工前，没人需要被打断）。
- 归入 Lead 专属工具（`EMPLOYEE_LEAD_TOOL_IDS`）+ 写类工具（`WRITE_TOOL_SET`，被叫停时要拦）。

### 仍未做

1. **求助等待态**（`task_ask` + `waiting`）：执行者发 `teammate_message` 问 Lead 后任务仍是
   `in_progress`，SLA 照常计时 —— 他其实在等人回话，却会被催「请回报进度」。要干净就得有
   「等待态 + 暂停 SLA + 答复后恢复」，且要改看门狗的状态口径，单独一轮做。
2. **真人改派 UI**：`task_update` 目前只有 Lead 工具入口，任务板没有「改派/改标题」按钮。

### 验证

- `tests/task-update.test.ts` **9 例**：契约（trim / 空调用拒绝 / 缺 taskId / Lead 专属且进协议段）+
  仓储（改标题不动 status 与 dispatch、换人不动闸、换给不存在的人抛错且不写入、空补丁幂等、CAS 冲突）
- 核心员工侧 **72 例**（task-dispatch + task-review + digital-employees + lead-tools）全绿

## 24. 求助等待（2026-11-01）：员工卡住时，任务该停下来等他

### 为什么要这个态

此前员工遇到问题只有一条路：`teammate_message` 问 Lead。消息能到、人也会回，但**任务状态一动不动** ——
它仍是 `in_progress`，`updated_at` 不再变，60 秒后 SLA 看门狗判 stale，群里出现：

> ⏰ 任务「X」停滞 12 分钟，请尽快推进或主动释放，避免被自动回收。

他确实在等人回话。**这条催促催的正是「他在等人」这件事本身**；再久一点变 overdue，
任务被回收回 `pending`，另一个员工接手，然后又卡在同一处 —— 等人等来了惩罚。

所以等待必须是**显式状态**，不能靠「安静」来表达。

### 状态：再加一列，不加第四种 status

`dasep_task` 新增四列（幂等 ALTER + 部分索引 `WHERE ask_state='waiting'`）：

| 列 | 含义 |
|---|---|
| `ask_state` | `NULL` = 不在等 / `waiting` = 已挂起等答复（SLA 暂停） |
| `ask_question` | 求助正文（原样给答复方看；答复后清空） |
| `asked_at` | 求助时刻（答复时按这段时长顺延 `claimed_at`） |
| `asked_to` | `lead` = 已投给团队 Lead（自动闭环）/ `human` = 降级给真人（真人不答就真卡住） |

理由与 `review_state` / `dispatch_state` / `cancelled_at` 完全同构：`status` 的 CHECK 只有三态，
旧库放宽 CHECK 必须重建表（有外键 + 索引）。而「等答复」在语义上就是 `in_progress` 的子态 ——
**人还在岗、会话还开着**，只是「现在不该催他」。

### 四处必须一起改（漏一处都不报错）

1. **SLA 查询**：`listInProgressForSla` 加 `AND (ask_state IS NULL OR ask_state <> 'waiting')`。
   不改 = 这套机制一点用都没有，还会让「等待」比「不等待」更容易被判超时（因为不再刷新 `updated_at`）。
2. **容错闭环**：`listForFaultLoop` 同样跳过。等待中的任务带着旧的 `last_error`，
   进去只会被当作「还在失败循环里」，进而重试/死信。
3. **终态与移交路径清等待态**：`complete` / `submit` / `cancel` / `release` / `recordReclaim` /
   `rejectReview` 全部清四列。不清的话详情页会出现「已完成 + 还在等人答」这种自相矛盾的展示。
4. **超时兜底**：没有它，「暂停 SLA」就等于「把任务永久藏起来」。

### 恢复时一定要顺延 `claimed_at`

```sql
claimed_at = claimed_at + (strftime('%s','now') * 1000 - asked_at)
```

这句是整节里最容易漏、代价最大的一处。SLA 的 `startedAt` 取 `claimed_at`，
等了两天再恢复，任务一睁眼就是 `overdue` → 立刻被回收。**员工等指示反而被判超时**，
是这套流程最容易得罪人的一种错。

（SQLite 的 UPDATE 右侧一律读旧行值，所以 `claimed_at` 与 `asked_at` 同时引用是安全的。）

### 谁来答

| 被问对象 | 判定 | 答复通道 |
|---|---|---|
| Lead | 团队有 `leadEmployeeId`、在职、且不是提问者本人 | 员工间消息（`mailbox.send`），员工会话收到「[答复·Lead] …」 |
| 真人 | 没有 Lead / Lead 已停用 / 投递抛错 → **降级** | 会话直投（`sendToTaskChat`）—— 真人不是员工，走 mailbox 会被「发件人不存在」拒掉 |

**降级是必须的**：投不出去还留在 `asked_to='lead'`，就等于任务静默停在 `waiting` ——
角标不亮、群里没声音，谁也不知道有活卡着。宁可让真人看见一个数字。

工具面：员工 `task_ask`（投递 + 挂起）、Lead `task_answer`（答复 + 恢复）。
`task_answer` 只给 Lead（进 `EMPLOYEE_LEAD_TOOL_IDS` / `WRITE_TOOL_SET`），
且必须是**这条任务所属团队**的 Lead —— A 队的活不该由 B 队 Lead 替人拍板。

### 超时：不替人拍板，但必须有人管

`task.askTimeoutHours`（默认 24，0 = 一直等）。到点后：

- 恢复任务（清等待态、顺延计时）
- 直投员工：「挂起 24 小时没有人答复，请你自己按最合理的方式推进，并把判断写进 `task_report`」
- 群聊留痕（系统身份）

**不是**「自动选一个方案」。最坏结果是员工做了个可复盘的决定，而不是任务静默死掉。

### 可见性

- **侧栏角标**：只数 `askedTo === 'human'` 的那些（员工卡在真人这里）。投给 Lead 的由 Lead 自己回，
  全算进来会让人天天看到一个「其实不归我点头」的数字，久了就学会忽略这枚角标。
- **任务板**：新增「待答复」tab（这一栏不过滤 `askedTo`，人作为团队负责人看得见全部）。
- **任务详情**：「等待答复」行显示问题原文 + 提出时间 + 在等谁，下面直接给答复输入框。
- **徽标**：青色（`--cyan`）。琥珀是「等人点头」（人的动作），青色是「人欠他一句话」，
  两种「等」方向相反，同色就分不清谁在等谁。

### 员工侧的连带约定

- `task_list_mine` 返回 `askState/askQuestion/askedTo`：自己要能看见「还挂着」，别重复提问。
- `task_report` 在等待中照记进度，但返回文案提醒「汇报 ≠ 答复已到」，并告诉他
  「不等了就直接 `task_complete` 交付」——交付会清掉等待态（`submit` 已清）。
- `task_complete` 在等待中**允许**（交付即出口），返回文案注明「此前挂起的求助已随交付撤销」。

### 验证

- `tests/task-ask.test.ts` **14 例**：挂起不动 status / 投递 Lead + 群留痕 / 无 Lead 降级 /
  投递抛错降级 / 答复清态 + 顺延计时 / Lead 与真人两条通知通道 / 不在等待时答复被拒 /
  交付与叫停清等待态 / SLA 跳过等待且恢复后回视野 / 超时兜底与 0 不兜底 / 列表排序与叫停剔除 /
  设置默认 24 与越界回落
- 员工侧全量 **160 例**通过；后端 tsc 0 错；前端 tsc 0 错（仅 `dasep-component` 既有噪音）；
  产物两级重建，壳 `dist/modules/dasep-employee/` 里能 grep 到「待答复」与 `badgeWaiting`

### 仍未做

1. **Lead 改方案后的一键回填**：现在 Lead 要答就答、要改就 `task_update`（后者只管没开工的任务），
   两件事在开工后只能靠答复追加 —— 没有「答复 + 同时改写任务说明」的组合动作。
2. **真人改派 UI**：`task_update` 仍只有 Lead 工具入口，任务板没有「改派/改标题」按钮（见 §23）。

---

## 25. 待办提醒（2026-11-01）：三道闸都会「等人」，但没人被提醒

§22–§24 把三道闸门都装上了：派发确认、求助答复、交付验收。它们有一个共同的形状 ——
**停住等人**。而"人"这一侧此前只有两个入口：数字员工页头像上的角标，以及团队聊天室里的
群播报。员工在**无 UI 会话**里干活，交付、卡住、请求授权都不会触发任何前端回调，所以：

- 人不打开员工页 → 不知道有人在等他；
- 员工也不在那个聊天室看 → 群播报只对 Lead 有用；
- 最后靠 `autoAcceptHours`（72h 自动通过）收场 —— **闸门等于没装**，只是把动作延后了三天。

§22 花力气做的那道闸，缺的不是规则，是**一条能把人叫过来的通道**。

### 做法：activate 级巡检，而不是页面里的 effect

巡检挂在 bundle 的 `activate`（壳启动时跑一次，与用户当期在哪个页面无关），60s 一轮 ——
与 SLA / 验收兜底同一个节拍（数据就是那轮巡检改的，再快也不会更新）。

**为什么不放员工页的 effect**：那等于"你打开页面才提醒你页面里有东西"，逻辑闭环但毫无用处。
`activate` 是模块被壳装配时执行的（`assembleBundles`），页面还没挂载就已经在跑了。

### 三条纪律（这三条决定了提醒能不能长期开着）

1. **只在增加时提醒**。减少静默（是他本人刚点的，再弹一句"已减少"是纯噪音）；
   持平也静默（一直不处理就一直不催 —— 催办是 SLA 的事）。每 60 秒重复同一条提示，
   两天后人就把提醒关掉，闸门又回到没人看的状态。**这是提醒最容易自杀的方式**。
2. **一轮一个往返**。新增 `employee/taskPendingSummary`：四个数字 + 开关一次返回。
   分四次取会出现"派发已减、验收还没加"的中间态，凭空造出假提醒；顺带省掉"再读一次设置"。
3. **失败静默、下轮重试**。DSH 未就绪、模块后端重启中都是常态；轮询一抛出去就再也不会提醒了。
   首轮拿到数据才建立基线，且首轮走**汇总文案**（"有 6 项待你处理（…）"），
   不把历史积压当成"新增"弹四遍。

### 通道：应用内 toast 一定生效，系统通知尽力而为

- **应用内**：`@dasep-ai/component` 的 `toast()`（模块 bundle 已把该包 external，与壳共用同一个
  `toastStore` 实例，壳根的 `<Toaster />` 会渲染它）。8 秒，带「数字员工：」前缀。
- **系统通知**：`new Notification()`，但**只在人不在应用里时**（`document.hidden` / 失焦）才发 ——
  人正看着界面还弹一个系统窗，既盖内容又重复。
  壳目前**没有启用 Tauri notification 插件**，WebView2 原生实现是否可用取决于运行环境，
  所以整段包在 `try/catch` 里，不可用就静默降级成 toast（不报错、不重试、不弹权限框骚扰）。
  → 需要跨应用提醒时，正解是主程序启用通知插件（属壳的改动，不在本模块范围）。

### 开关

`employeeModule.task.notifyPending`，**默认开**，设置页「交付验收 › 待办提醒」。
解析口径与验收开关同向：**只有字面 `false` 才关**（`'false'` / `0` / `null` 一律回落默认开）——
提醒失效是"静默"侧的风险，笔误不该让它悄悄不发生。

### 验证

- `tests/pending-notify.test.ts` **7 例**：只有增加才算（减少/持平静默）/ 多类合并成一条且顺序按流程 /
  无变化返回 null / 首轮汇总与明细一致 / 明细只列非零 / 开关默认开且只有字面 false 生效 /
  待答复只数 `asked_to='human'`
- 判定与文案抽成 `frontend/lib/pending-diff.ts`（零依赖纯函数），巡检在 `frontend/lib/pending-watch.ts`
  （浏览器侧）；这样"什么时候该弹"能单测，不必起浏览器
- 员工侧回归 **69 例**（派发/验收/改任务/求助/提醒/完成通知）全绿；后端 tsc 0 错；
  前端 tsc 0 错（仅 `dasep-component` 既有 TS6133 噪音）；产物两级重建，
  壳 `dist/modules/dasep-employee/index.js` 里能 grep 到 `taskPendingSummary` 与「项待你处理」

### 仍未做

1. **点击直达**：提醒只提示，不跳转到对应 tab（模块内没有稳定的跨页面路由能力，
   硬做会变成"点了没反应"）。有了路由再补。
2. **系统级兜底**：壳未启用通知插件前，人完全不在应用里时这条提醒到不了（详见上）。
3. **页面侧还没切到汇总接口**：`Employees.tsx` 角标仍分四次取（60s 一次，不值得为省三个往返
   去动那段状态逻辑；口径已经是同一套）。

---

## 26. 真人改派（2026-11-01）：`pending` 是换人，`in_progress` 是交接

§22–§25 之后，真人手里能做的只有「批 / 驳 / 答 / 验收」——**没有换人**。派发确认时发现
「这条该给另一个同事」，只能驳回让 Lead 重拆一遍；执行中派错了人，只能先叫停再重派。
两件事都把一个五秒的判断变成一轮往返，而 Lead 拆出来的东西往往是对的，只是派错了人。

### 为什么不复用 `taskUpdate({ ownerId })`

`taskUpdate` 是「改内容」：改个标题、补句说明，删掉重写也没关系。
换人完全不是这个量级 —— 要让**两个**员工各自知道（一个停手、一个接手），
`in_progress` 还得打断正在跑的那一轮。埋进同一个接口，迟早会出现「只想改个标题，
结果把人手上的活打断了」这种最难查的事故（两个动作的失败长得一模一样）。

所以单开 `employee/taskReassign`，由 `employee-task-reassign.ts` 一处实现，把三件事绑一起：

1. **换人 + 重置计时**（store 的 `reassign`）：`claimed_at` 从接手那刻重算。
   沿用前任的耗时会让他一接手就 overdue 被回收 ——「接手即背锅」是最快让人不敢用改派的方式。
2. **清 `ask_*` 四列**：那条求助问的是**前任**卡在哪。留着会出现「新人 + 任务还在等答复」，
   SLA 继续跳过，谁都不催，任务静默停住。
3. **先告知前负责人，再打断他**：顺序不能反 —— 打断会置 `interrupted_at`，
   之后投喂会被叫停闸门拦成 queued（与 `taskCancel` 同一条纪律）。

### 四档语义

| 任务状态 | 动作 | 投喂 |
|---|---|---|
| `dispatch_state='proposed'`（草案） | 只换人 | **不投** —— 投了就是绕过 §22 的派发确认闸 |
| `pending` + 已放行 + 前置已完成 | 换人 | 投（「先 `task_claim` 再开工」） |
| `pending` + 前置未完成 | 换人 | 不投（投了串行链就变并行），群里说明"等前置" |
| `in_progress` | **交接**：换人 + 清等待态 + 重置计时 + 打断前负责人 | 投两份（新的「你接手了 + 前任做过一部分，先看现场」／旧的「已改派，停手」） |

拒绝：已完成、已叫停（`cancelled_at` 非空，要**先于** status 判 —— `cancel` 也把 status 置 completed，
先判 status 会报「已完成」）、待验收（活已交完，换执行人没意义；要换先打回）、
**非本团队成员**（store 只校验"在职"，跨团队的人接不了这条活，这层必须自己判）。

### 新负责人的两句话

只给任务说明不够：他会当成从零开始，把前任已经改过的文件再改一遍。所以交接文案里明确
「前任做过一段时间、工作目录里可能有他改过的东西 —— 先看现场再动手，也别因为看着不对就回滚」。

### 验证

- `tests/task-reassign.test.ts` **9 例**：无人认领改派 / 已放行投喂新负责人 / 草案不投喂 /
  `in_progress` 交接（清等待态 + 重置计时 + 先告知后打断的顺序断言）/ 改给同一人幂等 /
  待验收拒绝 / 已完成与已叫停分别报错 / 非成员拒绝且不留痕 / 前置未完成不投喂
- 员工侧回归 **105 例**全绿；后端 tsc 0 错；前端 tsc 0 错（仅 `dasep-component` 既有 TS6133）；
  产物两级重建，壳 `dist/modules/dasep-employee/TaskDetailPage-*.js` 里能 grep 到「改派（会打断他）」
- 顺手修了 `employee-memory-distill.ts` 一处既有 TS2322（`teamId` 在 `undefined` 与 `''` 之间混用）

### 仍未做

1. **Lead 侧不覆盖执行期**：Lead 的 `task_update` 仍只允许 `status='pending'`，执行中改派只有真人能做
   （这是有意的：Lead 不该在别人干活时把他换掉，除非人点头）。
2. **任务板列表页没有批量改派**：入口只在任务详情页（一次一条，与"改派是慎重的判断"相符）。
3. 改派不会触发「重开任务会话」：新负责人若此前在这个任务上有旧会话（几乎不可能），
   沿用原会话；真要清上下文用「重开会话」按钮。
---

## 27. 答复即改任务（2026-11-01）：把「回头再改」并进答复这一个动作

§24 之后 Lead 手里有两条路：`task_answer` 答复求助，`task_update` 改任务说明（只限未开工）。
现实里员工卡住的常见原因**就是要求本身有问题**——口径不明、范围画错、交付物定义变了——
这时候正确的动作是「答一句 + 改说明」，而这两步被拆成了两个工具。

拆开的代价在实测里很稳定：**第一步会发生，第二步经常不发生**。答复发出去了，任务恢复了，
员工拿着旧要求一路跑到交付，验收时才暴露方向就错了；而那时候返工的成本已经是几倍。

### 为什么不放宽 `task_update` 了事

因为 `task_update` 的前提是「还没开工」。执行中允许改说明，就等于允许在不通知执行者的情况下
改掉他手上的验收标准——他会照着旧标准交付，而任务板上写着新标准，验收必然吵。所以执行中改说明
**必须**跟「告知他」绑在一起；而最合适的告知载体就是答复本身（他已经在等你回话）。

于是把新要求做成 `task_answer` 的可选参数 `revisedDescription`，由 `answerAsk` 一处实现。

### 四个必须守住的细节

1. **先改说明、再恢复任务**。答复正文里要贴新版说明；反过来的话，正文说的是新版、任务板上还是旧版，
   验收时变成扯皮（「你让我这么做的」「面板上写的是另一套」）。
2. **与当前说明一致（含仅首尾空白差异）不写库**。白推一次 revision 会让前端拿着旧 revision 的
   所有按钮失效，人只会看到「任务已被别人修改」，几次之后就不敢再点任何按钮。
3. **空串不当作「清空说明」**。破坏性动作不该藏在一次答复里；要清空说明请走编辑任务。
   同理只改说明、**不改标题**：标题是任务的身份锚（群聊卡片、blockedBy 依赖链都引用它），
   在答复里顺手改掉，人就找不到这条任务了。
4. **CAS 冲突 = 整体失败**。任务刚被别人改过（真人改派、另一轮 Lead 改说明）时 `update` 会抛，
   此时**不能退化成「只答复不改说明」**——那正是这个参数要消灭的错。工具返回如实说明：
   答复没提交、若你写了新说明它可能已落库、重试前先看清当前说明。

### 投给员工的正文

`answerBody` 在改过要求时会追加一段：

```
【任务要求已更新，以下面这段为准（整段覆盖原说明）】
<新版说明全文>

你此前按旧要求做过的部分，先判断哪些还有效：与新要求冲突的一律按新要求改掉，
别把两套要求的产物混在一起交上来。
```

**必须贴全文**，不能只说「说明已更新，去看任务板」：员工照着这句话干活，让他再查一次就一定有人不查
（上下文被压缩之后尤其如此）。后半句也不是客套——没有它，员工会把旧产出和新要求拼在一起交付。

群播报在有 revise 时加一句【并已更新任务要求】：团队其他人也需要知道标准变了。
没改的时候绝不加这句，否则它变成套话，人就不看了。

### 前端

任务详情页答复框下加「同时更新任务要求」勾选，展开时**预填当前说明**——后端是整段替换，
给一个空白框等于让人手抄一遍旧要求，抄漏的部分就静默消失了；预填后他做的是增删改。

顺手修了一个既有坑：`act()` 原本不返回成败，调用方用 `.then(() => setAnswerText(''))` 清空输入框，
**失败也清**。答复框里是一整段可执行指示，写失败被清掉等于惩罚认真的人。现在 `act` 返回 boolean，
只在成功时清空。这个坑对所有用 `.then` 清输入的按钮都成立，不只是答复。

### 验证

- `tests/task-answer-revise.test.ts` **7 例**：不传=旧行为 / 改说明落库且正文含全文 /
  仅空白差异不写库 / 空串不当作清空 / 群播报按需出现 / 真人通道同样生效 / revision 过期整体失败
- 员工侧回归 **112 例**全绿；后端 tsc 0 错；前端 tsc 0 错（仅 `dasep-component` 既有 TS6133）
- 产物两级重建，壳 `dist/modules/dasep-employee/TaskDetailPage-*.js` 可 grep 到「同时更新任务要求」

### 仍未做

1. **答复里不能换负责人**：换人是改派的活（§26），代价与语义都不同，硬塞进答复会把「答一句话」
   变成「顺手改了三条任务」。
2. **执行中改标题仍无入口**：Lead 只能改说明。真觉得标题错了，说明写清「标题该是 X」，
   或者由真人走编辑任务（现状）。
---

## 28. 时间轴归属契约（2026-11-01）：最关键的几件事恰好是隐形的

复盘一条任务时看的是任务详情页下半部的时间轴。它**不是**「按任务查审计」，而是从团队审计里
筛出「属于这条任务」的记录，判据只有一个：`detailJson` 里出现 `"taskId":"<id>"`。

§22–§27 加的五道闸都记了审计，但其中一半**没写 `taskId`**——求助、Lead 答复、真人答复、
批准/驳回派发、改派、汇报、改任务、认领、完成、叫停、释放，全部落在这条判据之外。
后果很安静：前端做了再漂亮的中文映射也没用，它们根本不会出现在时间轴上。
于是「这条活卡在哪一步」这个视图里，恰好是**新增的全部「等人」环节**在隐形——
而复盘最想看的正是「等了多久、谁答的、答之前停了几天」。

### 修法

1. **补 `taskId`**：所有单任务的 `task/*` 审计统一带 `taskId`。`target` 靠不住——有的写 id、
   有的写标题、有的写人名，时间轴以前也在偷偷依赖它，这次借机把归属字段统一。
2. **前端补映射**：`eventLabel` 从 10 个动作扩到 30 个，覆盖三道闸 + 改派 + SLA 看门狗 +
   容错闭环（超时回收 / 负责人停用回收 / 转死信 / 自动重试）+ 授权裁决。
   未识别的动作仍回落原始 action 串（不隐藏，否则出现新动作时人会以为「没发生」）。
3. **钉住契约**：`tests/task-timeline-audit.test.ts` 扫源码，断言每条 `task/*` 审计的
   `detailJson` 附近都出现 `taskId`。白名单只有两个**批次级**动作（`task/plan` 一次拆多条、
   `task/assign-lead` 一次派多条）——它们属于「谁按了按钮」，不进单任务时间轴；
   另有一条断言检查白名单没腐烂（动作改名/删除时要同步清理）。

源码扫描测试是脆的，但它守的正是「不报错、只是少几行」这类静默失效，失败信息还直接给行号。
相比之下，为这件事去跑一遍 RPC 集成测试成本高得多，而且同样会漏掉「新写的审计忘了字段」。

### 验证

- 契约测试 **2 例**通过；员工侧回归 **114 例**全绿
- 后端 tsc 0 错、前端 tsc 0 错（仅 `dasep-component` 既有 TS6133）；产物两级重建
- 主程序零改动

### 仍未做

- 时间轴没有「分页」：`auditStore.list({limit: 200})` 取团队最近 200 条再按任务筛，
  团队很忙时老任务的时间轴会被截断。真实修法是给审计表加 `task_id` 列并建索引 ——
  那是 `dasep-storage` 的改动（主程序），不在本轮范围。
