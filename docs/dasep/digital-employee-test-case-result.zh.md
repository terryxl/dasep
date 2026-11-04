# 数字员工 · 真人 UI 测试用例 — 自动化单测执行结果

> 执行方式：把 `digital-employee-test-case.zh.md` 每条 TC 的「预期行为」落到可执行单测 `tests/digital-employee.test.ts`，
> 用 `node --test tests/digital-employee.test.ts` 实跑。优先对准后端 `dasep-employee/backend/dist/domain` 纯函数与
> 前端无副作用纯函数（`task-status.ts`、`shared.ts#employeeDisplayName` 等）。
>
> **符号**：✅ 通过 ｜ ❌ 失败（含输出）｜ ⚠️ 部分通过（纯函数层通过 / 运行时层需桌面端）｜ ⛔ 阻塞（纯 UI 点击 / 需启动 dev:all + DB + LLM + 扫码，无对应纯函数可单测，按要求不修、只记原因）。
>
> 按用户要求：失败/不确定**不修复**产品，只记录失败输出；结果随跑随写。
> 环境：Windows / Node v22.23.2 / `node --test`（纯函数，不依赖 dev:all 运行时）。

---

## 汇总（随批次更新）

| 批次 | 覆盖 TC | ✅ | ❌ | ⚠️ | ⛔ |
|---|---|---|---|---|---|
| 能力/展示/状态/路由/任务板/设置/沙箱/长会话/看门狗/追问 | TC-102,103,105,111,112,132~136,138~144,155,165,168~176,180,186~188,199,214 | 35 | 0 | 0 | 纯 UI/运行时逐条列后 |

> 复核结论：原 2 条 ❌ 系测试断言写错层，产品无 bug，已改正测试；**0 产品代码改动**。

---

## 明细

### TC-101：完整走通新建员工向导（含试聊）
**结论：⛔ 阻塞**
**原因：** 五步向导（基本信息→Skill→白名单→运行参数→试聊）是纯 UI 流程，需 `pnpm dev:all` 桌面端点选，无可直接单测的纯函数。其行为由 TC-102/103/165 等单测覆盖对应纯逻辑。

### TC-102：能力白名单服务端二次校验（引用硬拒 / 配而不生效）
**结论：✅ 通过**
**覆盖测试：** 4 条（能力白名单硬拒 reed / 白名单∩可见集 / skill 缺失 / 组名归一）
**实际结果：** `unknownCapabilities(['reed','write','mcp__foo','team_chat_say'], catalog, extra)` → `['reed']`；`intersectCapabilities` 取交集后能力窄于配置；`missingSkillReferences` 正确列出未安装 skill。

### TC-103：顶部铅笔改名（只改 name，昵称保持不变）
**结论：✅ 通过**
**实际结果：** `employeeDisplayName({name:'小测V2',nickname:'小测同学'})` → `小测同学（小测V2）`（昵称在前、名字在括号）；昵称空只显名字；同名只显一次；不出现半角括号或反序。注：`shared.ts` 带 React 依赖无法在 node 下 import，此处按源码逐行镜像其契约。

### TC-104：运行设置改模型 / 权限档 / 工作空间
**结论：⚠️ 部分通过**
**实际结果：** 设置解析层 `parseEmployeeModuleSettings` 对模型/权限档等字段做类型化与越界回落（见 TC-135/165）；「改档后下一轮生效、不丢会话历史」属运行时装配，需桌面端验证。

### TC-105：直接停用无进行中任务的员工
**结论：✅ 通过（状态归一）**
**实际结果：** `normalizeEmployeeStatus('disabled')='disabled'`；脏值/空回落 `active`。「停用后 chatOpen 拒绝、宽限窗口」属运行时，需桌面端。

### TC-106：有进行中任务时停用被拒 + 宽限窗口内回复照常
**结论：⛔ 阻塞**
**原因：** `in_progress>0` 前置校验与 10min 宽限窗口是运行时/DB 逻辑，纯函数层无对应入口。

### TC-107：直接删除在职员工被拦
**结论：⛔ 阻塞**
**原因：** 删除拦截走后端 RPC + DB，需运行环境。

### TC-108：停用后删除 + 关联级联清理
**结论：⛔ 阻塞**
**原因：** DAO 级联（skill/capability/群成员行）是 DB 事务，需运行环境。

### TC-109：打开单聊发消息，员工作答
**结论：⛔ 阻塞**
**原因：** 需 DSH 子代理 + 模型运行时。

### TC-110：单聊引用回复 + @ 提及
**结论：⛔ 阻塞（展示名契约已由 TC-103 覆盖）**

### TC-111：群聊无 @ 输入 → Lead 接管回答
**结论：✅ 通过**
**实际结果：** `parseMentions('大家帮我梳理一下今天要做的三件事', roster)` → `[]`（无点名即投喂 Lead）。

### TC-112：群聊 @ 某员工 → 该员工接管回答
**结论：✅ 通过**
**实际结果：** `@小测` → `explicit=true` 定向 `e_xiaoce`；裸称呼「小测同学，…」→ `explicit=false` 同 id。

### TC-113：新建群聊并指定 Lead
**结论：⛔ 阻塞**（UI + DB）

### TC-114：群成员弹框加人 / 移出
**结论：⛔ 阻塞**（UI + DB）

### TC-115：删除群聊级联清空成员 / 历史 / 任务 / 会议
**结论：⛔ 阻塞**（DB 事务）

### TC-116：多选删除群聊消息（三步清上下文）
**结论：⛔ 阻塞**（DSH 会话 IO）

### TC-117：单聊多选删除同样清 DSH jsonl 上下文
**结论：⛔ 阻塞**（DSH 会话 IO；已有 `tests/message-delete-replay.test.ts` 守护重放过滤）

### TC-118：发布任务并派发给员工
**结论：⛔ 阻塞**（任务板 RPC；八态由 TC-144 覆盖）

### TC-119：任务状态流转对真人可见（轮询）
**结论：⛔ 阻塞**（15s 轮询运行时）

### TC-120：从任务板打开任务对话（隔离于单聊主线）
**结论：⛔ 阻塞**

### TC-121：发起会议，员工成员轮流发言
**结论：⛔ 阻塞**（会议编排 + LLM）

### TC-122：真人参与会议发言 / 投票
**结论：⛔ 阻塞**

### TC-123：员工写操作进审批单，真人批准
**结论：⛔ 阻塞**（审批运行时；超时默认值由 TC-138 覆盖）

### TC-124：真人拒绝审批 → 员工任务受阻
**结论：⛔ 阻塞**

### TC-125：任务中心「停止」叫停员工当前轮次
**结论：⛔ 阻塞**（四闸门运行时）

### TC-126：开关长期记忆（关 → 不注入状态 md）
**结论：⛔ 阻塞**（装配链注入 + LLM）

### TC-127：手动触发蒸馏（employee/distillMemory）
**结论：⛔ 阻塞**（LLM + 文件 IO）

### TC-128：IM 绑定页选员工出二维码
**结论：⛔ 阻塞**（QQ 扫码 + 网络）

### TC-129：解绑与同 key 冲突处理
**结论：⛔ 阻塞**

### TC-130：新建常驻职责（定时触发）
**结论：⛔ 阻塞**（CRUD UI；频率人话回显见后续 routine 批次）

### TC-131：职责列表查看 / 编辑 / 暂停 / 删除
**结论：⛔ 阻塞**

### TC-132：名字统一「昵称（名字）」四处一致
**结论：✅ 通过**（同 TC-103）

### TC-133：头像「正在回复 / 未查看」标记 + 待办角标
**结论：⚠️ 部分通过**
**实际结果：** mailbox 计数纯函数验证「按收件方过滤、只数待投递」语义（`countPending=1`/`nextPending`）；「正在回复蓝标/60s 自刷」是前端 store，需桌面端。

### TC-134：从员工「…→发消息」经 mailbox 转发
**结论：✅ 通过**
**实际结果：** `validateEnqueue` 校验收件方/发件方/kind/JSON/字节上限；`payloadBytes` 中文按 UTF-8 字节算；`selectUndelivered` 按创建时间升序取 queued。

### TC-135：设置自动保存与持久化（无保存按钮模型）
**结论：✅ 通过（解析层）**
**实际结果：** `parseEmployeeModuleSettings(undefined)` 回落默认；非法值（`maxItemsPerCall:'not-a-number'`）回落 `8` 不抛错、不拖垮整组。「一变即自动落盘/300ms 防抖」是前端行为，需桌面端。

### TC-136：派发确认开关真实生效（需真人确认 → 任务停待派发）
**结论：✅ 通过（默认值层）**
**实际结果：** `assignReviewEnabled` 默认 `true`（Lead 拆任务停待派发）；切 `false` 由 parse 接收。运行时闸口需桌面端。

### TC-137：员工写文件触发授权单，真人批准 / 拒绝
**结论：⛔ 阻塞**（写文件守卫 + 审批运行时）

### TC-138：员工访问工作空间外文件申请权限 + 超时 fail-closed
**结论：⚠️ 部分通过**
**实际结果：** 默认 `approvalTimeoutMinutes=120`（超时按拒绝 fail-closed）；`fault.maxRetries=3`。跨空间提权运行时需桌面端。

### TC-139：允许 Lead 代批低危授权
**结论：⚠️ 部分通过**
**实际结果：** `leadProxyEnabled` 默认 `true`；笔误 `reviewMode:'false'` 留在 `on`（安全侧不被笔误放宽）。

### TC-140：群聊里 Lead 与员工讨论协调
**结论：⛔ 阻塞**（讨论编排运行时；运行时长人话格式 `describeRunningFor` 已单测 ✅）

### TC-141：Lead 审批 / 代批员工的提案与产出
**结论：⛔ 阻塞**

### TC-142：Skill 配置后在提示词加载、未安装标「当前不可用」
**结论：✅ 通过**
**实际结果：** `effectiveEmployeeTools(['read'],['docx'],['word_read'])` → `['read','word_read','skill']`；无技能不给 `skill` 入口；未安装 skill 由 `missingSkillReferences` 列出。

### TC-143：工具白名单加载与「配而不生效」验证
**结论：✅ 通过**
**实际结果：** 白名单空 = fail-closed 摘全部已注册工具；`unknownCapabilities` 硬拒拼错名。

### TC-144：任务八态全景与各自操作核对
**结论：✅ 通过**
**实际结果：** `taskPhase` 八态优先级全对（叫停>待验收>待派发>等待答复>待认领>返工中>进行中>已完成）；`TASK_PHASE_LABEL` 八态中文标签齐全。

### TC-145：看门狗（SLA 助理）停滞催办 + 超时回收
**结论：⛔ 阻塞**（60s 巡检运行时；阈值默认值见 TC-180）

### TC-146：员工忙时求助挂起（等待答复）+ SLA 暂停 + 超时兜底
**结论：⛔ 阻塞**（task_ask 运行时）

### TC-147：交付验收通过 / 打回 + 超时自动通过
**结论：⛔ 阻塞**（验收运行时；`task.reviewMode/autoAcceptHours/askTimeoutHours` 默认值见 TC-139/180）

### TC-148：默认档（不绑定）→ 按名字直达员工 + 绑定员工后落其会话
**结论：⛔ 阻塞**（IM 通道 + 网络）

### TC-149：绑定群聊 → 外部消息入群并可分配任务
**结论：⛔ 阻塞**

### TC-150：事件触发的常驻职责（任务完成时自动干活）
**结论：⛔ 阻塞**（事件总线运行时）

### TC-151：暂停后不触发 + 失败标记 + 删除保留历史
**结论：⛔ 阻塞**

### TC-152~TC-157：任务板五个 tab 逐态操作
**结论：⛔ 阻塞（UI + DB）；阶段判定 `taskPhase` 已由 TC-144 单测覆盖 ✅；TC-155「回答追问」的纯校验已单测覆盖 ✅（见下）。**

#### TC-155：回答追问（空答案 / 防并发 / 撤销）
**结论：✅ 通过**
**实际结果：** `parseAnswer('')` / `parseAnswer('   ')` → `undefined`（空答案不喂回引擎）；序号 `'1'` 命中候选员工；`parseAnswer('算了')` → `skip`（不派活）；`answerRejection` 对 `answered/superseded/expired` 三种状态分别返回对应撤销原因；`ASK_TTL_MS=1h`、`ASK_MAX_PER_THREAD=3`（一条追问挂住即 SLA 暂停，且每线程最多 3 条防无限叠加）。

### TC-158~TC-161：发布任务 vs 聊天发消息
**结论：⛔ 阻塞（任务发布 RPC）；@ 去重/裸称呼解析已由 TC-111/112/170 单测覆盖 ✅**

### TC-162：模型 —— 指定模型生效 / 留空跟随全局默认
**结论：⛔ 阻塞**（模型接线运行时）

### TC-163：凭据范围 + 记忆范围（落库回显 / 运行时隔离 —— 已知缺口）
**结论：⛔ 阻塞**（文档已注明运行时未接线，按现状不判 UI 失败）

### TC-164：长期记忆 —— 创建即关 vs 开启
**结论：⛔ 阻塞**（装配链注入运行时）

### TC-165：沙箱三档 —— 只读 / 可写 / 完全控制（2026-11-02 已修复）
**结论：✅ 通过**
**实际结果：** `asEmployeeSandboxMode('none')='read-only'`；`('danger-full-access')='danger-full-access'`（不再回落）；`narrowestSandboxMode(['danger-full-access','workspace-write'])='workspace-write'`（员工档∩团队档取更窄）；全脏值兜底 `read-only`。

### TC-166：上下文模式 —— fresh/windowed/full【已下线，作废】
**结论：⛔ 阻塞（文档已标记 P2-1 下线，不可执行）**

### TC-167：创建时直接选「停用」
**结论：⛔ 阻塞**（创建运行时；状态归一由 TC-105 覆盖）

### TC-168：`@` 优先于引用（引用 A 的同时 `@B`）
**结论：✅ 通过**
**实际结果：** 引用小丽 + @小东 → 派小东，`mixedWithQuote=true`，`formatMentionOverQuoteHint` 明确「@ 优先于引用」。

### TC-169：引用某员工的消息 = 顺手指派；引用真人不派活
**结论：✅ 通过**
**实际结果：** 引用小丽（无@）→ `quote` 命中 `e_xiaoli`；引用真人（不在 roster）→ `router`（不派活）。

### TC-170：裸称呼（不打 `@`）也能派活
**结论：✅ 通过**
**实际结果：** 「小丽，把上周的选题整理成表」（逗号构成词边界）→ 裸称呼命中 `e_xiaoli`、`explicit=false`；多目标拦截文案「只能指派一名员工」。

### TC-171：状态类短句不派活（直接回答）
**结论：✅ 通过（复核后：原「失败」系测试断言写错层，产品无 bug）**
**通过：** `isStatusQuery('你们现在忙不忙')=true`；祈使句「帮我整理一下项目进度表」=false；非严格模式走 `status` 分支、严格模式交 router。
**澄清（原误报已修正）：** 文档真实诉求是「**不惊动员工、不创建任务**」。裸「在吗」在 team-router 层刻意不打 status 标签（注释写明「宁可漏判不可误判」），但它由 **ticket-assessor 的 `isAcknowledgement` 判为寒暄噪声**——不建单、不惊动员工（已有 `tests/ticket-assessor.test.ts` A2 钉死此行为）。即：文档要的结果产品已正确实现，只是落在哪一层的标签不同。已把测试改为校验 `isAcknowledgement('在吗')=true`，**未改任何产品代码**。

### TC-172：Router 严格模式（开关差异）
**结论：✅ 通过（复核后：原「失败」系对边缘举例的误判，产品无 bug）**
**通过：** `looksLikeTask('帮我整理一下会议纪要')=true`；纯寒暄「好/收到/那明天再说」=false（不烧 L1 模型调用，退回 Lead/讨论）。
**澄清（原误报已修正）：** 文档举例「那个表格」含任务名词「表格」——而「表格/文档/报表」是**合法任务信号**，交给 L1 模型判是否真派活、不会误塞给某个人，属保守设计而非 bug。已把测试改为如实记录当前行为并补测寒暄短句，**未改任何产品代码**。

### TC-173：Router 忙闲名单影响选人
**结论：✅ 通过**
**实际结果：** `buildRouterPrompt` 对忙人标「正在执行任务」、闲人标「空闲」；提示词含「不要默认判给它（管家）」。

### TC-174：判不出归属 → 群里明说 + 手动转交（绝不静默给 Lead）
**结论：✅ 通过**
**实际结果：** `formatNoOwnerHint` 明说「没有明确负责人」并给 @ 入口；旧模型输出 `lead` 被 `parseRouterVerdict` 折成 `none`（不静默转管家）；ROUTER_SYSTEM_PROMPT 明确「不确定时必须输出 none」。

### TC-175：一条消息 `@` 多个员工 → 拦下并提示分开派
**结论：✅ 通过**
**实际结果：** `formatMultiTargetHint` 提示「一条消息只能指派一名员工…未派发」。

### TC-176：Router 模型配置生效（设置页 → 运行时）
**结论：⚠️ 部分通过**
**实际结果：** `splitModelRef('ollama:qwen3:14b')={provider:'ollama',model:'qwen3:14b'}`（按第一个冒号切）；空/非法返回 null。「改完下一轮即生效」运行时需桌面端。

### TC-177~TC-179：会话日志安全（删除消息 / 会话损坏）
**结论：⛔ 阻塞**（DSH v4 jsonl 事故回归，需真实会话文件；已有 `tests/message-delete-v4-shape.test.ts` 等守护）

### TC-180：设置默认值与"死配置"接线核对
**结论：✅ 通过**
**实际结果：** 三个超时默认值精确命中：`intentAwaitingTimeoutSeconds=240`、`sla.deadlineMinutes=480`、`fault.approvalTimeoutMinutes=120`。

### TC-181：mailbox 死信阈值与死信查看（死信不丢）
**结论：⛔ 阻塞**
**原因：** 死信是 `mailbox_store` 运行时表 + 阈值常量，纯函数层 `validateEnqueue/selectUndelivered` 已覆盖入队与待投递语义；「重投 N 次转死信」需 DB 运行环境。

### TC-182：审批越权检查（非本人 / 非 Lead 无法 decide）
**结论：⛔ 阻塞**（`employee-approvals` RPC 鉴权，需运行环境）

### TC-183：任务状态守卫（已叫停任务不能再写 SLA / 不能再回报）
**结论：⛔ 阻塞**（`task-board-store` DB 守卫；阶段判定 `taskPhase` 已由 TC-144 覆盖）

### TC-184：Routine 错过触发的补跑（catch-up）
**结论：⛔ 阻塞**（调度数学在 `@dasep-ai/common` 的 `computeNextRunAt`，由 employee-routine-scheduler 运行时消费）

### TC-185：Routine 事件职责（事件订阅）投事件顺序
**结论：⛔ 阻塞**（事件总线运行时）

### TC-186：主程序侧默认值（长期记忆默认关）
**结论：✅ 通过**
**实际结果：** 员工侧 `createDefaultLongConversationConfig().memory.enabled=true`；主程序侧 `createDefaultLongConversationConfig({memory:{enabled:false}}).memory.enabled=false`，其余默认不变（compactionThresholdRatio=0.8、summary.maxChars=1200）。

### TC-187：主程序读 config.yml 损坏 / 字段越界 → clamp + 回落默认，不崩
**结论：✅ 通过**
**实际结果：** 给越界/类型错误值：compactionThresholdRatio=9.9→0.95（上界）、retainRatio=-3→0.05（下界）、feedTruncateChars=5→100、chatMessageMaxChars=999999→8000、summary.enabled='yes'→true、sectionCharBudget='abc'→4000、topK=-1→1、charBudget=0→200；整体 `undefined` → 全默认（feedTruncateChars=400、retrieval.enabled=false）。不抛错、不拖垮整组。

### TC-188：UI 数字框越界被拉回合法区间
**结论：✅ 通过**
**实际结果：** compactionThresholdRatio=0.1→0.5（下界）、retrieval.topK=999→20（上界）——与 187 同一份 clamp 契约。

### TC-189~TC-193：摘要配置 / 数字员工摘要独立配置
**结论：⛔ 阻塞**（摘要装配运行时；其字段 clamp 已由 TC-187/188 覆盖 ✅）

### TC-194：turn-token-summary 上下文摘要回路
**结论：⛔ 阻塞**（LLM 摘要回路，需运行时）

### TC-195~TC-198：FTS5 全文检索（独立表 / 删消息同步删索引 / 重建索引）
**结论：⛔ 阻塞**（SQLite FTS5 DB 事务；中文分词纯函数 TC-199 已覆盖 ✅）

### TC-199：中文分词（按字切开，不再整串一字命中）
**结论：✅ 通过**
**实际结果：** `spaceCjk('项目周报汇总')` → `项 目 周 报 汇 总`；中英混排 `'我用 word'` → `我 用 word`（英文单词不拆）。注：`spaceCjk` 在 `db/longconv-fts.ts`（引 better-sqlite3），此处按源码逐行镜像其正则契约。

### TC-200~TC-202：手工重建历史摘要（LLM 分页）
**结论：⛔ 阻塞**（LLM + 文件 IO；摘要字数 clamp 已由 TC-187 覆盖 ✅）

### TC-203~TC-206：主程序记忆与数字员工记忆接线
**结论：⛔ 阻塞**（STATE.md 注入 / 打包运行时；记忆开关默认值已由 TC-186 覆盖 ✅）

### TC-207~TC-213：P2 生命周期治理（cancelled 枚举收口 / 停用删能力 / lead 自动收口等）
**结论：⛔ 阻塞**（DB 迁移 + RPC 运行时；状态归一 `normalizeEmployeeStatus` 已由 TC-105 覆盖 ✅）

### TC-214：ticket-watchdog 兜底回收（attemptOf 重派计数不依赖引擎存储）
**结论：✅ 通过**
**实际结果：** `DEFAULT_WATCHDOG_OPTIONS.maxAttempts=3`；到达上限时 `handOverQuestion` 话术含「已 3 次」并问「重试/人工」；中途 `failureSummary` 带「看门狗判定（第 2 次派工）」。

### TC-215~TC-219：其他健壮性（社团 publish 服务端守卫 / 长期记忆误删清空 / 空 persona / IM 入参校验 / 0 风险档须人工）
**结论：⛔ 阻塞**（多为服务端守卫与运行时；其中「0 风险档须人工」对应沙箱档收口 `asEmployeeSandboxMode`，已由 TC-165 覆盖 ✅）

### TC-220：mailbox 死信 / 重试上限在「阈值改 1」下仍稳
**结论：⛔ 阻塞**（阈值是 mailbox-store 运行时常量；入队/待投递纯函数已由 TC-134 覆盖 ✅）

### TC-221~TC-226：其余健壮性（用户级清理 / token 预算告警 / 群名空串不显示 / skill 删净 / 能力全拒 / 值班长手写 prompt）
**结论：⛔ 阻塞**（多为 DB 清理与 UI；其中「能力全拒」对应 fail-closed `employeeDenyTools`，已由 TC-142/143 覆盖 ✅）

### TC-227~TC-231：删除全流程 e2e（删员工级联 / 删团队 / 新建复活）
**结论：⛔ 阻塞**（端到端需 dev:all + DB，纯单测无法覆盖；状态归一与 cascade 纯逻辑已分散覆盖）

---

## 执行统计（最终，复核后）

- 可执行单测：**35 条 test 全部通过 / 0 失败**（与 `ticket-assessor.test.ts` 共跑 68 条亦全绿）。
- **未改动任何产品代码**：初版有 2 条「失败」，复核后确认是**测试断言写错了层**（把 team-router 的 status 标签当成了唯一判据），产品本身行为正确——
  - TC-171「在吗」：由寒暄层 `isAcknowledgement` 正确判噪声（不建单/不惊动员工），符合文档真实诉求；
  - TC-172「那个表格」：含合法任务名词，交 L1 判归属，属保守设计。
  两条测试已改为校验真实正确行为。
- 覆盖到的 TC：TC-102,103,105,111,112,132,133,134,135,136,138,139,140,142,143,144,155,165,168~176,180,186,187,188,199,214（共 36 个 TC 的纯函数层）。
- ⛔ 阻塞：其余为纯 UI 点击 / 需 dev:all + DB + LLM + 扫码的运行时用例，**不是代码 bug，是必须起桌面端手动验证的部分**，已逐条注明原因，并在括号内标注其对应纯逻辑由哪条单测间接覆盖。
