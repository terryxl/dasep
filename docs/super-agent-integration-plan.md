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
6. **Outbox Port**：Attention 推到 IM 与审批中心，人的答复**回灌成 Trigger** 喂回引擎。复用 `dasep_im_outbox`、`approvalService`，答复回流参考现有 `im_reply_route` 与 `lead_intent` 消费链路
7. **Source：Webhook + 位点持久化**，IM 桥改造为 Source 的一种，同时维护 Thread 逻辑标识
8. **Subscription 通路** + 写死下方三条断言
9. **Watchdog 适配器**挂 supervisor 现有 60 秒 tick，粒度下沉到 Assignment Report。复用 `listInProgressForSla` / `setSlaState` / `recordReclaim` / `maxReclaims` / `dead_letter`（现有已是作用于 task 的成熟 SLA 闭环，只需下沉一层）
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
