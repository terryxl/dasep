# 数字员工模块优化审计（第二轮）—— 容错 / 超时 / 授权

- 审计日期：2026-10-31
- 审计范围：`dasep-modules/dasep-employee` backend 核心代码（RPC 层、会话服务、mailbox 服务、审批聚合、SLA 看门狗、DB 层、设置默认值）
- 方法：对第一轮审计（2026-10-30）落地项做代码级回读验证；聚焦**授权、超时、容错**三个维度找增量缺口；每条对照行业通用做法给优化思路与优先级
- 结论速览：上轮审计的核心项已落地（SLA 看门狗、mailbox 原子占位、CAS 任务板、真人发件人服务端定案、审批归属聚合等），本轮新发现 **21 个增量优化点**：授权 7 个、超时 8 个、容错 6 个；其中 **5 个 P0**（冒名发言、RPC 身份自报、投递超时/双投/无退避）建议优先修复。

### 状态总览（截至 2026-10-31 第四批）

| 维度 | ✅ 已完成 | 🟡 部分完成 | ⏳ 未开始 |
| --- | --- | --- | --- |
| 授权 | A2、A3、A6 | A4（姓名定案 + 轮次限权；真人身份待 A1）、A5（同 key 冲突拒绝 + 解绑限本人 + 前端「确认接管」；binder 身份校验待 A1） | A1、A7 |
| 超时 | T1、T2、T3、T4 | — | T5、T6、T7、T8（T8 已按决策搁置） |
| 容错 | F2、F5、F6 | — | F1、F3、F4 |

> A1（RPC 身份定案）是当前唯一的 P0 遗留，也是 A4/A5/A6/A7 与 T8 的共同前置：
> 模块 RPC 的 handler 签名是 `(args) => Promise<unknown>`（`dasep-core/src/rpc/module-channel.ts:55`），
> 宿主没有把调用方身份传给 handler 的通道，而真实的 `user:<uuid>` 身份（S21）本身也还没接入 ——
> 现在的 `callerUserId(args)` 只能读 `args.userId`，缺省落 `user:local` 占位。
> 所以「写操作服务端身份定案」必须先改信封契约（`ModuleRpcHandler` 增加 context 参数）+ 接入真实用户身份，
> 属于跨仓改造，不是模块内能自己收口的。

---

## 一、上轮审计落地项（本次代码回读确认 ✅）

| 项 | 代码证据 |
| --- | --- |
| SLA 看门狗：60s 巡检，stale 催办 / overdue 回收，评级翻转才动作，单轮失败不阻断 | `index.ts` supervisorTimer（~640-858） |
| mailbox 原子占位投递 + 崩溃残留回收 + 死信隔离（毒丸不计 pending 上限） | `mailbox-store.ts` claimForDelivery / resetStaleClaims / recordDeliveryFailure；`enqueue` 排除 dead_letter |
| 任务板 CAS revision + 状态机拒绝，source_key 唯一幂等 | `task-board-store.ts`（staleError / revision 判定）；schema `uq_dasep_task_source` |
| 团队聊天室真人发件人服务端定案（user:uuid 校验、拒系统身份、拒 'user:local'） | `employee-rpc.ts` teamChatSend（~964-973） |
| 员工回复回写：停用宽限窗口（与运行登记 TTL 同源 10min），回写失败绝不阻断会话 | `employee-reply.ts`（REPLY_DISABLED_GRACE_MS / flushEmployeeReplyToChat） |
| Lead 意图：awaiting 超时兜底 + 毒丸隔离（maxAttempts 终态）+ stale 认领回退 | `lead-intent-store.ts`；`index.ts` leadIntentTimer |
| 审批归属聚合（sessionId→员工→团队/任务）+ Lead 仅代批 autoDecidable + leadProxyEnabled 总开关 | `employee-approvals.ts`（decide / policyOf） |
| 授权请求存活时长已接线（approvalTimeoutMinutes 现读 config.yml，无缓存） | `employee-approvals.ts`（~138-146） |
| 会话重开（sessionRestart）修正 cwd 漂移 + 取消在跑轮；执行中追加（runningTurns TTL 10min） | `employee-rpc.ts` sessionRestart；`employee-running-turns.ts` |
| 定时器防重入 in-flight 锁；任务消息走每任务独立会话（不污染主线） | `index.ts`（~407）；`mailbox-service.ts` deliverTask / sendTaskChat |

---

## 二、新发现：授权缺口（当前最薄弱维度，7 条）

### A1【P0】RPC 写操作身份全客户端自报，服务端不校验
- **现状**：`callerUserId(args)` = 读客户端透传的 `args.userId`，缺省占位 `user:local`（`employee-rpc.ts:326-327`）。所有写方法（upsert / remove / setStatus / addMember / removeMember / imBind / approvalRespond / meetingClose / sessionRestart …）的审计与部分判定（如 teamChatSend 真人路径的 senderId）都建立在这个自报身份上。
- **风险**：任何能触达 `/api/dasep-employee/*` 的进程或页面（DevTools console、注入脚本、同宿主其他插件）可冒充任意 userId 执行管理操作；审计追责失真。单机桌面暂时「能用」，但 IM 桥接、多用户、云端化后就是硬伤。
- **行业做法**：桌面/插件体系的 RPC 不信任 body 里的身份字段——Electron IPC 校验 sender frame、VS Code 扩展用 `package.json` 权限声明 + activation gate；服务端会话持有调用方身份，写方法一律取服务端解析值。
- **优化思路**：① 壳装配时把真实调用方身份注入 handler 上下文（从信封/会话取，不读 args）；② 方法分级：管理类写操作需「管理员身份」或至少「本机主人」；③ 审计 userId 全部取服务端解析值，`callerUserId(args)` 只作兼容回退。

### A2【P0】teamChatSend 员工路径可冒名：senderId 客户端自报、无 active/成员校验
- **现状**：`senderKind=employee` 时 `senderId = requireString(args.senderId)`（`employee-rpc.ts:968-970`），只验「非空字符串」。真人路径已服务端定案，员工路径仍是裸信任。
- **风险**：任意调用者可用任意员工 id 在任意团队发言；已停用员工也可借该通道发言（绕过停用禁言语义）；跨团队冒充。
- **行业做法**：消息系统发件人一律由服务端凭据解析（bot token / 会话绑定身份），不存在「调用方指定 senderId」的公开通道。
- **优化思路**：员工路径改为服务端解析：`args.senderId` → 校验存在 + `status=active` + 是目标团队成员（与 `employee-reply.ts` 的 teamsOf + 停用宽限口径对齐）；不满足则拒绝并审计。

### A3【P1】真人群聊发言无「属于该团队」成员校验
- **现状**：`teamChatSend` 真人路径校验了 `user:uuid` 格式与系统身份，但**不校验该 userId 是否为目标团队的 human 成员**（`employee-rpc.ts:967-975`）。
- **风险**：任意合法身份可向任意团队发消息——内容进团队聊天室并触发 Lead 意图投喂，等于跨团队信息注入。
- **行业做法**：群聊写权限按 membership 判定（飞书/Lark 群消息 API 校验调用方在群；Slack 按 channel 写权限）。
- **优化思路**：发送前校验 human sender 是团队 human 成员或系统身份；`LOCAL_HUMAN_USER_ID` 本机身份作为显式白名单。

### A4【P1】会议发言 / 投票 / 推进轮次身份自报
- **现状**：`meetingRespond` / `meetingVote` 的 `speakerKind/speakerId/speakerName` 全部客户端自报（`employee-rpc.ts:1406-1422, 1524-1540`）；`meetingRound` 任意调用者可推进轮次。
- **风险**：冒名员工发言/表决、任意推进会议节奏，共识纪要可信度受损。
- **行业做法**：会议系统（飞书妙记/会议）发言者身份由会议成员会话绑定；投票限在场成员。
- **优化思路**：employee 型 speakerId 校验存在 + active + 团队成员；human 型校验 userId 属团队；meetingRound 限 Lead / 管理员。

### A5【P1】IM 绑定无归属权限与防劫持
- **现状**：`imBind` 只校验目标（员工/团队）存在，**externalKey 无「唯一占用者」语义**——任何 userId 可把同一微信/QQ 群 key 绑到任意目标（覆盖别人绑定）；`imUnbind` 按 id 直接删，无「只能删自己绑的」校验（`employee-rpc.ts:1638-1673`）。
- **风险**：外部消息被劫持（真人发给 A 的消息进了 B 的会话）；绑定被他人静默解绑导致失联。
- **行业做法**：IM bot 绑定需归属验证（扫码/验证码确认），绑定记录记 binder；覆盖需原 holder 确认或管理员操作；解绑限本人。
- **优化思路**：① binding 表补 `binder_user_id` / `created_at`；② 覆盖同 key 返回冲突错误而非静默覆盖；③ 解绑/覆盖要求同 binder 或管理员。

### A6【P1】审批真人代批无「属于该 ask 团队」校验
- **现状**：`approvalRespond` 的 human 分支只传 userId，`decide` 未按 `userId ∈ ask.teamId 的 human 成员/管理员` 校验（`employee-approvals.ts` decide）。
- **风险**：跨团队互批；任意人能批准/否决任何员工授权（含命令/网络类高危项）。
- **行业做法**：审批流权限 = 发起团队的管理员/指定审批人（RBAC 角色矩阵），跨团队需升级或委托记录。
- **优化思路**：human decide 时校验归属（团队 human 成员或全局管理员白名单），否则 `forbidden` 并审计。

### A7【P2】会话管理操作无权限范围（为多用户预留）
- **现状**：`interrupt / resume / sessionRestart / chatOpen` 任意调用者可操作任意员工（`employee-rpc.ts:1470-1523`）。
- **优化思路**：按「员工所属团队 ∩ 调用者团队」收紧；IM 桥接外部触发入口尤其需要。

---

## 三、新发现：超时缺口（8 条）

### T1【P0】投递 feed 无单条超时，卡死会拖垮整个恢复循环
- **现状**：`claimAndDeliver` 的 feed（`sendChat / sendTaskChat`）无 `Promise.race` 超时（`mailbox-service.ts:131-140`）；`recoverPending` 有 in-flight 锁，若 feed 永不返回（LLM/DSH 挂起），整个 60s 巡检循环被占用，**其余消息全部滞留**，且该消息永远无法重投/转死信。
- **行业做法**：队列 worker 对单条消息有 processing timeout（BullMQ job timeout / Temporal activity timeout / SQS visibility timeout），超时 → 失败重试或死信。
- **优化思路**：feed 包一层超时（建议 5min，与 stale claim 阈值对齐）+ try/catch 保证单条失败不阻塞循环；超时按「失败」处理（resetClaim + attempts+1）。

### T2【P0】claim 无租约心跳：长投喂被误判 stale 重投 → 双投
- **现状**：投递占位 `delivery_claimed_at`；`resetStaleClaims(5min)` 在每次 `recoverPending` 开头执行（`mailbox-store.ts:116-123`）。feed 若超过 5min（长任务 openTaskChat + 上下文注入可能很慢），下一轮把 claim 重置 → **同一条消息投两次**（重复任务派发 / 重复消息）。
- **行业做法**：租约续期（lease renewal / heartbeat）——worker 处理期间周期性刷新 claim；或投递完成才释放 + 消息级幂等 key。
- **优化思路**：① feed 期间刷新 `delivery_claimed_at`（简单心跳）或让 feed 整体短于 5min（依赖 T1 的超时兜底）；② 消息级幂等：deliverTask 以 `(mailbox, taskId)` 防重（task 会话本身幂等 open），chat 消息可加 delivery dedup key。

### T3【P0】失败重试无退避：5 次 = 5 分钟烧完转死信
- **现状**：`recoverPending` 每 60s tick 重试全部 queued，每次失败 attempts+1，上限 5（`MAILBOX_DELIVERY_MAX_ATTEMPTS = 5`，`mailbox-service.ts:23`）。收件员工会话长期忙碌（长 turn）时，消息 5 分钟内烧完额度进死信。
- **行业做法**：指数退避（1s/2s/4s…封顶 + jitter）；或按 `next_retry_at` 时间戳跳过未到期消息。
- **优化思路**：表加 `next_retry_at`（按 attempts 计算：1→0s，2→60s，3→5min，4→15min），未到期跳过；死信阈值接上配置 `employeeModule.fault.maxRetries`（现配置未用于 mailbox）。

### T4【P1】审批超时无「超时通知」，员工静默失败
- **现状**：`employee-approvals.ts:10` 注释明确「120s 超时 → 静默按拒绝处理 → 员工不知道为什么」。存活时长已接线（T 已修），但超时后 ask 直接消失（decide 返回 not-found），**没有**把「授权已超时被拒」回执注入员工会话或任务板。
- **行业做法**：审批超时动作可配（拒绝 / 自动放行 / 升级）+ 超时事件回执给 worker，避免「假死」。
- **优化思路**：巡检 tick 扫超时 ask → 落「超时拒绝」审计 + mailbox notice 通知员工 + 任务板标记原因（可复用现有 notice 通道）。

### T5【P2】RPC handler 无调用级超时
- **现状**：所有 handler 直接执行，DB/IO 卡死 → 前端请求永久挂起，无统一超时与错误码。
- **行业做法**：RPC 框架统一 deadline（gRPC deadline / HTTP 网关超时）。
- **优化思路**：信封层包 `Promise.race(handler, timeoutMs)`；写方法超时后靠 CAS 幂等防重。

### T6【P2】会话无空闲回收（idle GC）
- **现状**：chatOpen 后会话永久保留，只有显式 close / 停用 / rebuild（默认关）。长期不用的会话占 DSH 会话资源、上下文过期。
- **行业做法**：会话空闲超时自动关闭/归档（Cursor / Claude Code session 清理）；DSH 自身 auto-compact 只是压缩不是回收。
- **优化思路**：单聊主线 N 天未活跃 → 自动 close（保留审计 + 会话记录）；UI 提示可重开。

### T7【P2】会议无 idle 自动关闭
- **现状**：meeting 只有手动 `meetingClose`，不推进的会议永久 open。
- **优化思路**：最后活动（transcript 时间）超过 N 小时 → 自动 close + 空摘要提示；或至少 UI 高亮。

### T8【P1】assignReviewEnabled / reviewTimeoutAction 已落库但未生效（接线缺口）
- **现状**：`employee-settings.ts:29-30` 注释明确「流程实现前本开关只落库不生效」；`reviewTimeoutAction / reviewTimeoutMinutes` 同样未接线。
- **优化思路**：任务板 `pending_review` 状态 + 审核区（SLA 巡检挂同一 tick 的超时动作：auto-approve / reject / escalate）；这是把「Lead 派单需真人确认」从配置位变成真实流程的关键一步。

---

## 四、新发现：容错缺口（6 条）

### F1【P1】无 provider/LLM 级重试与熔断
- **现状**：sendChat 失败即失败（mailbox 侧靠队列重投，但**会话内执行失败无重试、无降级、无熔断**）；员工会话执行异常对用户不可见（只有日志）。
- **行业做法**：LLM 调用指数退避重试（429/5xx）+ fallback 模型链 + 熔断器（OpenAI SDK / LangChain retry / AWS Bedrock failover）。
- **优化思路**：会话执行层封装——瞬时错误重试 1-2 次（退避）；连续 N 次失败 → 标记员工「执行异常」，任务板显示原因；可选 fallback 模型（员工已有 setModel）。

### F2【P2】死信无管理面（DLQ 查看 / 重投 / 清理）
- **现状**：`dead_letter=1` 只是「停止重投 + warn 日志」（`mailbox-store.ts:125-138`）；无 UI/接口查看死信、无重投按钮、无原因分类。
- **行业做法**：死信队列管理（BullMQ / SQS DLQ：查看、重投、保留期、原因标签）。
- **优化思路**：RPC 加 mailbox 死信列表 + 重投/清空接口 + 任务板「投递异常」区块。

### F3【P2】任务 checkpoint 未用于断点恢复
- **现状**：`taskProgress` 记录进度/失败（CAS 保护），但重启/回收后接手员工拿不到任务中间状态（已做步骤、已产文件、结论）；SLA 回收只退回 pending，无上下文交接。
- **行业做法**：LangGraph checkpointer / Temporal 持久化执行状态——恢复时注入「任务快照 + 已完成步骤 + 产物清单」；任务交接给新员工时 prompt 携带 checkpoint。
- **优化思路**：taskProgress 扩展为「步骤清单 + 产物索引」；重派/认领时把 checkpoint 摘要注入会话开场（与 sessionRestart 的交接摘要机制复用）。

### F4【P2】无可观测性指标（重试率 / 死信率 / 超时率 / 停滞率）
- **现状**：全部靠 `.dasep` 日志 + 审计表；无聚合指标、无看板、无告警（超时/死信只 warn）。多处 `.catch(() => {})` 静默吞异常（如 `resetStaleClaims`）。
- **行业做法**：OpenTelemetry traces + SLO 看板 + 告警（错误预算）。
- **优化思路**：轻量指标计数（进程内累加，巡检 tick 落审计/指标表）；核心指标：投递成功率、死信数、任务 overdue 率；吞掉的 catch 至少补 debug 级日志。

### F5【P1】SLA 回收无冷却与认领防抖
- **现状**：overdue → auto release 回 pending（`index.ts:725-750`）；同一员工可立即重新认领同一任务 → 「认领-超时-回收」死循环，无认领失败计数。
- **行业做法**：分配策略带 backoff/冷却（Temporal retry policy per attempt；K8s CrashLoopBackOff 类比）。
- **优化思路**：任务加 reclaim 计数；回收后原 owner 冷却 N 分钟不得再认领同一任务；连续 N 次无人完成 → 升级人工。

### F6【P1】Lead 意图投喂无合并/冷却：真人连发多条 → Lead 被刷屏
- **现状**：`teamChatSend` 中每条 human 消息（有 Lead 时）都触发 task-intent 投喂（`employee-rpc.ts:987+`）；真人连续发 3 条短消息 → Lead 收到 3 条意图，重复判定浪费轮次。
- **行业做法**：意图窗口合并（debounce）：同一窗口内合并消息为一个 intent；或对 Lead 意图投喂加冷却（如 30s 内只投最新合并版）。
- **优化思路**：awaiting 意图存在且未超时 → 新 human 消息并入（更新 originalText/追加），而非新建；超时后落首条。

---

## 五、行业实践对照表

| 能力域 | 我们现状 | 行业成熟做法 | 差距 |
| --- | --- | --- | --- |
| 消息/任务投递 | 自建 mailbox：原子 claim + 死信 + 重启恢复 | BullMQ / Temporal / SQS：租约心跳、指数退避、DLQ 管理、幂等 key | 无心跳、无退避、死信无管理面 |
| 执行恢复 | taskProgress 只记录进度 | LangGraph checkpointer / Temporal 持久化执行状态，恢复注入 checkpoint | checkpoint 未用于断点续跑 |
| 会话生命周期 | 显式 close + rebuild（默认关）+ DSH auto-compact | 空闲会话自动归档/回收 | 无 idle GC |
| 调用超时 | 无（依赖前端） | RPC deadline / activity timeout 全覆盖 | 无统一超时 |
| LLM 容错 | 无重试/降级/熔断 | 指数退避 + fallback 模型链 + 熔断器 | 会话执行失败不可见 |
| 授权 | 客户端自报 userId；发件人部分服务端定案 | 服务端凭据解析身份；membership/RBAC；绑定归属验证 | 员工冒名、跨团队写、IM 绑定劫持 |
| 审批 | 归属聚合 + Lead 代批分级 + 存活超时 | 审批流权限矩阵 + 超时动作可配 + 回执 | 超时无通知、真人代批无团队校验 |
| 可观测性 | 日志 + 审计表 | SLO 看板 + 告警（错误预算） | 无聚合指标 |
| 任务分配 | SLA 三段式 + overdue 回收 | 重试冷却 + 升级人工 | 无冷却、无认领防抖 |

---

## 六、优先级路线图

### P0（本周）：消除冒名 / 双投 / 卡死 / 快速死信

> 实现记录（2026-10-31）：✅ 项已落地并验证（tsc + `node --test` 全绿，dist 已重编译）。
> - ✅ **A2**：`employee-rpc.ts` teamChatSend 员工路径服务端定案（存在+在职+团队成员三校验，senderId/senderName 由服务端解析，停用即禁言）；真人路径复用共享 team 查询。
> - ✅ **T1**：`employee-mailbox-service.ts` 新增 `withFeedTimeout`（5min 硬超时，对齐 stale claim 阈值），DSH 卡死不再拖垮 60s 巡检恢复循环。
> - ✅ **T2**：`IMailboxStore`/`mailbox-store.ts` 新增 `touchClaim` 租约心跳（30s 刷新 delivery_claimed_at），`claimAndDeliver` 内心跳+超时+finally 清理；新增 DAO 契约测试（阈值内占位保留不可双投、超阈值回收可重投）。
> - ⏳ **A1**：待做（需先与 dasep-core RPC 信封对齐，方案先行）。
> - ✅ **T3**：mailbox 表加 `next_retry_at`（新表 DDL + 老库幂等 ALTER）；失败后指数退避（30s/60s/120s…封顶 15min）写回，`pendingAfterRestart`/`listPending` 跳过未到期消息；死信上限由硬编码 5 改为现读 `fault.maxRetries`（默认 3）；新增 DAO 契约测试（退避窗口不空转、到期可重试、超限死信停止调度）。

> 实现记录（2026-10-31 第三批）：✅ A3 / A4(部分) / T4 / F5 / F6，🟡 F2(接口就绪)。
> - ✅ **A3**：`teamChatSend` 真人路径补「必须为该团队 human 成员」校验；`LOCAL_HUMAN_USER_ID` 作为本机占位身份显式白名单（单机桌面没有「加入团队」动作，挡掉它等于谁都发不了言）。
> - 🟡 **A4**：员工型发言者/投票人的**展示名**改为服务端取库（`resolveSpeakerName`），杜绝「拿别人名字写进纪要」；`meetingRound` 若显式声明 `operatorKind=employee` 则要求是该团队 Lead。**成员/在职校验原本就在数据层**（`assertTeamSpeaker`：员工存在+在职+团队成员；真人须 `user:<uuid>` 且为团队成员）。完整真人身份定案仍待 A1。
> - ✅ **T4**：`EmployeeApprovalService.sweepTimeouts()` + `onExpired` 回调；`index.ts` supervisor tick 每 60s 主动清扫（此前只在「有人查授权列表」时才结案 → 没人看任务板时员工干等到数据源 30min 硬超时）；超时落审计 `approval/timeout-reject` + 团队聊天室系统回执（谁 / 哪条任务 / 哪个工具 / 等了多久）。
> - ✅ **F5**：`dasep_task` 加 `reclaim_count` / `last_reclaimed_at` / `last_reclaim_owner_id`（老库幂等 ALTER）；新增 `recordReclaim`（与人工 `release` 分开：主动放弃不该被算作回收，否则正常协作也把人锁进冷却）；`claim` 加冷却闸门（只约束原负责人，换人接手不受限）；连续回收达 `sla.maxReclaims` → `markDeadLetter` 升级人工并在群里说明。冷却与上限进设置页「SLA」tab。
> - ✅ **F6**：`notifyTaskIntent` 加意图合并 —— 同团队同 Lead 尚有 **awaiting** 意图且未超窗口（`assign.intentMergeWindowSeconds`，默认 30s）→ 追加原文而不新建；**仍投喂一次**（只改库不投喂 = Lead 根本看不到新增内容）。Lead 已回复（pending）或超窗口则照常新建（否则判定与原文脱节）。DSO：`findAwaitingForLead` / `appendAwaitingText`。
> - 🟡 **F2**：`listDeadLetters` / `reviveDeadLetter` / `purgeDeadLetters` 三层打通（DAO → service → RPC `mailboxDeadLetters` / `mailboxRevive` / `mailboxPurgeDead`），前端 rpc 客户端已接。**清理用归档（`dead_letter=2`）而非物理删除**——消息体留作取证，所有 `dead_letter=0` 的调度/计数查询自然跳过。任务板「投递异常」区块 UI 未接（下一步）。
> - 🟡 **A5**：`imBind` 同 key 改指不再静默覆盖 —— 已绑到其他目标时抛冲突错误，改绑必须显式 `takeover=true`（审计里记 `replaced`）；`imUnbind` 校验 binder（非本机占位身份且绑定建立者不同则拒绝）。真正的 binder 身份定案仍待 A1。

1. ⏳ **A1** RPC 写操作服务端身份定案（推广 teamChatSend 真人路径的做法到全部写方法；需先对齐 dasep-core 信封）
2. ✅ **A2** 员工发言服务端定案 + active/成员校验
3. ✅ **T1** feed 单条超时 + 恢复循环防阻塞
4. ✅ **T2** claim 租约心跳 / 消息级幂等防双投（心跳已落地；彻底去重的消息级幂等 key 仍为后续项）
5. ✅ **T3** 重试退避 + 死信阈值接 `maxRetries` 配置

### P1（两周）：权限边界 + 失败可见 + 流程接线
6. ✅ **A3** 真人群聊成员校验（本机占位身份白名单）
7. 🟡 **A4** 会议发言/投票身份校验 + meetingRound 限权（姓名定案 + Lead 限权已做；完整真人身份待 A1）
8. 🟡 **A5** IM 绑定归属与防劫持（同 key 冲突改为显式 `takeover` 拒绝静默覆盖；解绑校验 binder；记录建立者 `user_id` 列原本就有。真正的 binder 身份定案待 A1）
9. ✅ **A6** 审批真人代批团队校验（`decide` 里按 ask 所属团队的 human 成员判定；占位身份 `user:local` / 零号 UUID 不做约束——A1 之前没有「某个人」，硬校验会把自己锁死。真实 `user:<uuid>` 才生效）
10. ✅ **T4** 审批超时通知（审计 + 聊天室回执）
11. ⏸ **T8** assignReview 接线 —— **搁置**：第一轮 P1-3 已按决策把「派单前人工审核」开关从设置页撤下（该配置位零消费者，属于"配置骗人"）。现在再接 pending_review 审核区会与那个决策直接矛盾；要做需重新立项（先把审核流程语义定清楚，而不是先接线）。
12. **F1** provider 重试/熔断，执行失败对用户可见
13. ✅ **F5** SLA 回收冷却 + 认领防抖
14. ✅ **F6** Lead 意图投喂合并/冷却

### P2（后续增强）：管理面 + 生命周期
15. **A7** 会话管理操作权限范围（多用户预留）
16. **T5** RPC 调用级统一超时
17. **T6** 会话空闲回收；**T7** 会议 idle 自动关闭
18. ✅ **F2** 死信管理面（DAO/service/RPC + 任务板 UI 全通：折叠式「⚠ 投递失败（N）」区块，可单条重投 / 批量归档，60s 刷新）
19. **F3** checkpoint 断点恢复（步骤清单 + 产物索引 + 交接注入）
20. **F4** 可观测性指标 + 告警

---

## 七、验证覆盖与缺口

- 已回读文件：`index.ts`、`employee-rpc.ts`（全文）、`employee-session-service.ts`（关键段）、`employee-mailbox-service.ts`（全文）、`employee-approvals.ts`、`employee-reply.ts`、`employee-running-turns.ts`、`db/mailbox-store.ts`、`db/digital-employee-schema.ts`（DDL/索引）、`domain/employee-settings.ts`、`db/lead-intent-store.ts`（关键段）、`db/task-board-store.ts`（关键段）。
- 未覆盖：前端调用侧（dasep-desktop）、`dasep-core` 的 RPC 信封实现（A1 的服务端定案方案需与其对齐）、DSH 会话层（T1/F1 的 sendChat 内部行为）。
- 标注：P0/P1/P2 的「成本/影响」为审计评估值，非量化测量；T3 的退避间隔为建议值，可调。

---

## 八、第四批落地记录（2026-10-31）

> 口径：先把语义明确的做完，语义有分叉的先列出来讨论（沿用第一轮的做法）。
> 本批**只改代码 + 文档状态**，编译与真机验证由项目负责人在本机执行。

### 8.1 本轮新增落地

| 项 | 落点 | 说明 |
| --- | --- | --- |
| **A6** 审批代批团队校验 | `employee-approvals.ts#decide` + `isPlaceholderIdentity` | 真人代批前校验「是否该 ask 所属团队的 human 成员」；团队**未声明** human 成员时保持旧语义放行（本地单用户默认态）；命中不了 → `forbidden` + warn 审计。占位身份（`user:local` / `0000…0000` / `0000…0001`）不参与判定，等 A1 接入真实身份后自动生效。 |
| **F2** 死信管理面（UI） | `TaskBoard.tsx` | 新增折叠区块「⚠ 投递失败（N）」：单条**重投**（清死信 + 计数归零 + 清退避 → 回 queued）、**全部归档**（`dead_letter=2`，正文留作取证）。正常运行时 N=0 → 整块不渲染；60s 刷新（死信是低频事件，不跟授权的 5s 节奏）。payload 预览会尝试解出正文首句，便于判断"这条能不能救"。 |
| **A5** 前端接管确认 | `ImBindingPanel.tsx` + `employee.rpc.ts#imBind` | 后端改为「同 key 静默覆盖 → 抛错」之后，前端必须给出可操作路径：捕获该错误 → `confirm` 让用户显式「确认接管」→ 带 `takeover: true` 重试；取消则原绑定不动。否则功能上等于"绑定坏了"。 |

### 8.2 顺带修掉一个真 bug（不在 21 条清单内，但一直在坑人）

**现象**：SLA 看门狗的全部团队回执（停滞催办 / 超时回收 / 回收升级人工）**从来没有真正发出去过**。

**根因**：`chatStore.send` 对 `senderKind='human'` 强制 `user:<uuid>`（`db/chat-store.ts` 的 `USER_ID_RE`），
而 `index.ts` 里六处回执都传 `senderId: 'system'` → 必抛「真人发件人必须为 user:<uuid>」，
外层 `try/catch` 把它当"通知失败"吞了。表现为：任务超时了，群里一片安静，只有日志里一条 warn。

**修法**：`index.ts` 顶部定义 `SYSTEM_SENDER_ID = 'user:00000000-0000-4000-8000-000000000000'`（与
`employee-rpc.ts#SYSTEM_USER_ID` 同值同义：固定零号 UUID 代表"系统"，不是某个真人），六处统一替换。
与 `LOCAL_HUMAN_USER_ID`（尾号 1，本机主人）区分开，前端 `isMine` 不会把系统回执判成"我发的"。

### 8.3 仍然卡住 / 需要讨论的

1. **A1（唯一 P0 遗留）**：模块 RPC handler 签名只有 `(args)`，宿主没有传调用方身份的通道。
   要动 `dasep-core/src/rpc/module-channel.ts` 的 `ModuleRpcHandler` 契约 + 接真实用户身份（S21），
   跨仓改造，**不建议在模块内自己糊**。A4/A5/A7 的"真身份"部分都挂在它后面。
2. **T8**：与第一轮 P1-3 决策冲突（已撤下审核开关），见上表说明。
3. **T5 / T6 / T7 / F1 / F3 / F4**：都是 P2 或大件（统一超时、空闲回收、provider 熔断、checkpoint 恢复、指标告警），
   本轮没动 —— 需要先定"做到哪一层"（例如 F1 是接 provider 的重试，还是模块侧包一层熔断？两者成本差一个量级）。
4. **T4 的"任务板原因"**：本轮只做了「审计 + 聊天室回执」。想把原因写进任务行需要走
   `taskBoard.progress({ failed })`，但那会连带 `retry_count+1` —— 授权超时不是"执行失败重试"，会把重试语义污染掉。
   要做的话建议单独加一列（如 `blocked_reason`），而不是复用 `last_error`。
