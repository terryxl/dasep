# 数字员工模块运行时可配参数清单

> 盘点范围：`dasep-modules/dasep-employee/backend/src`（2026-10-30）。
> 「建议落点」三选一：**团队** = 复用 `dasep_team.routing_policy` JSON 扩键；**全局** = 新增 `dasep_module_settings` 键值表；**实体** = 已有列，缺 UI。
> 优先级：P0 = 直接支撑「Lead 拆分→人工审核→再分配」场景；P1 = 行为明显该让用户调；P2 = 高级/暂缓。
>
> ⚠️ **2026-11-03 更新**：下表是「改造前硬编码」的历史基线，**A~F 组绝大多数已落到
> `employeeModule` 配置（设置 · 数字员工页可调）**，默认值以
> `dasep-modules/dasep-employee/backend/src/domain/employee-settings.ts#DEFAULT_EMPLOYEE_MODULE_SETTINGS`
> 为准。本轮调高的三项：B1 兜底超时 **60s → 240s**、C4 总时限 **2h → 8h（480min）**、
> E3 授权存活 **30min → 120min**。依据：意图无「处理中」态、长任务被 2h 硬线系统性误伤、
> 授权超时按拒绝结案（fail-closed）30 分钟对非值守场景过短。

## A. 派单审核（P0，当前缺失的能力）

| # | 参数 | 默认/现状 | 硬编码位置 | 建议落点 |
|---|---|---|---|---|
| A1 | 派单前人工审核开关（reviewRequired） | ❌ 无此环节，拆完即派 | task_assign：`employee-collab-tools.ts:741`；意图消费者：`index.ts:507` | 团队 |
| A2 | 审核范围（仅 Lead 工具派单 / 含 @ 意图自动派单） | ❌ 两条路都直派 | 同上 | 团队 |
| A3 | 审核超时动作（超时自动放行 / 拒绝 / 转真人） | ❌ 无 | — | 团队 |
| A4 | 审核超时时长 | ❌ 无 | — | 团队 |
| A5 | 派单任务初始状态 | 无 `pending_review` 状态（`dasep_task.status` CHECK 约束，需迁移） | `digital-employee-schema.ts` | 全局（建表迁移） |

## B. Lead 意图链（P1）

| # | 参数 | 默认/现状 | 硬编码位置 | 建议落点 |
|---|---|---|---|---|
| B1 | Lead 未判定兜底超时 | 60s | `index.ts:609` `AWAITING_TIMEOUT_MS` | 全局 |
| B2 | 意图消费重试上限（毒丸隔离） | 3 次 | `index.ts:574` | 全局 |
| B3 | 意图轮询间隔 | 2s | `index.ts:430/596` | 不建议暴露 |
| B4 | 意图花名册范围（仅团队成员 / ∪ 全库在职员工） | 恒为并集 | `index.ts:462` | 团队 |
| B5 | 目标拆分长任务阈值（>N 字不拆） | 120 字 | `task-router.ts:35` | 全局 |
| B6 | 单次派单上限 | `TASK_ASSIGN_MAX_ITEMS=8` | `collab-contract.ts:227` | 全局 |

## C. SLA 看门狗（P1，全部硬编码）

| # | 参数 | 默认/现状 | 硬编码位置 | 建议落点 |
|---|---|---|---|---|
| C1 | 产出停滞阈值 outputStallMs | 10min | `index.ts:601` | 全局 |
| C2 | 进度停滞阈值 progressStallMs | 15min | `index.ts:602` | 全局 |
| C3 | 升级阈值 escalateMs | 45min | `index.ts:603` | 全局 |
| C4 | 总时限 deadlineMs | 2h | `index.ts:604` | 全局 |
| C5 | overdue 自动回收开关（现在超时即强制 release） | 恒开 | `index.ts:692` | 团队 |
| C6 | 巡检 tick | 60s | `index.ts:815` | 不建议暴露 |
| C7 | 每轮扫描上限 | 50 条 | `index.ts:648/753` | 不建议暴露 |

## D. 容错闭环（P1）

| # | 参数 | 默认/现状 | 硬编码位置 | 建议落点 |
|---|---|---|---|---|
| D1 | 瞬态失败自动重试上限 | `MAX_TASK_RETRY=3` | `task-fault.ts:17` | 全局 |
| D2 | 瞬态故障特征正则清单（中英文） | 18 条写死 | `task-fault.ts:20` | 全局（P2） |
| D3 | unknown 故障处置（现按业务失败转死信） | 恒死信 | `index.ts:759` | 全局（P2） |

## E. 审批 / 授权（P1）

| # | 参数 | 默认/现状 | 硬编码位置 | 建议落点 |
|---|---|---|---|---|
| E1 | Lead 代批开关（是否允许 approval_decide） | 恒开 | `employee-approvals.ts` | 团队 |
| E2 | Lead 可代批工具白名单 | 6 个文件写类工具 | `employee-approvals.ts:41` `LOW_RISK_WRITE_TOOLS` | 全局 |
| E3 | 员工授权请求存活时长 | 30min（headless 会话） | `employee-session-service.ts:642` 语义 | 全局（P2，受 vendor 制约） |

## F. 选人匹配（P1；`routingPolicy` 已消费但键少、无 UI）

| # | 参数 | 默认/现状 | 硬编码位置 | 建议落点 |
|---|---|---|---|---|
| F1 | 匹配策略 strategy | capability-match | `matching.ts:190 policyOf` | 团队（已有键） |
| F2 | 缺省选 N 人 maxMembers | 3 | `matching.ts:204` | 团队（已有键） |
| F3 | 排除标签 excludeTags | 空 | `matching.ts:205` | 团队（已有键） |
| F4 | 打分权重 MATCH_WEIGHTS（标签/关键词/负载/成功率） | 0.4/0.3/0.2/0.1 | `matching.ts:24` | 全局 |
| F5 | 负载满分基准 LOAD_FULL | 5 个在办 | `matching.ts:32` | 全局 |
| F6 | 无历史中性成功率 | 0.5 | `matching.ts:35` | 全局（P2） |
| F7 | team_form 缺省拉人上限 | 3 | `collab-contract.ts:589` | 全局 |

## G. 会议策略（P2；已有 JSON 快照机制，缺 UI + 默认值外置）

| # | 参数 | 默认/现状 | 硬编码位置 | 建议落点 |
|---|---|---|---|---|
| G1 | 轮次上限 maxRounds | 3 | `types.ts:476`、meeting-store 默认值 | 团队（已有列） |
| G2 | 共识最少同意数 minAgree | 2 | `types.ts:477` | 团队（已有列） |
| G3 | 是否允许表决 allowVote | false | `types.ts:478` | 团队（已有列） |
| G4 | 行动项提取关键词（「行动项/TODO/Action」） | 写死 | `meeting-summary.ts` | 全局（P2） |

## H. 配额与消息限制（P2）

| # | 参数 | 默认/现状 | 硬编码位置 | 建议落点 |
|---|---|---|---|---|
| H1 | 团队配额 maxEmployees/maxMembers/maxTasks/maxMeetings | 不限制 | `quota.ts`（已有纯函数校验，无 UI） | 团队（已有列） |
| H2 | 任务板任务总数上限 | 256 | `task-board-store.ts:10` | 全局（P2） |
| H3 | mailbox 每收件方待投递上限 | 64 | `domain/mailbox.ts:13` | 全局（P2） |
| H4 | mailbox 单条字节上限 | 65536 | `domain/mailbox.ts:15` | 全局（P2） |
| H5 | 群聊/私信正文上限 | 2000 字 | `collab-contract.ts:133/143`、`chat-store.ts:6` | 全局（P2） |

## I. 实体级设置（已有列，缺 UI；不属于本次「动态参数」主体）

- 员工级：`model`、`sandboxMode`、`contextMode`【**已下线（P2-1）**：假开关，装配链已停止消费，列保留】、`credentialScope`、`capabilityAllowlist`、`capabilityTags`、`status`（`types.ts:23` Employee）
- 团队级：`workspacePath`、`sandboxMode`、`credentialScope`、`leadEmployeeId`（`types.ts:86` Team）

## 落地顺序建议

1. **P0**：A 组（审核开关 + `pending_review` 状态迁移 + 任务板审核区）——唯一要动表的一组；
2. **P1 第一批**：C5（自动回收开关）、E1/E2（代批范围）、B1/B2/D1（超时与重试）——全部走 `routing_policy` 扩键 + `dasep_module_settings` 表，无表结构风险；
3. **P1 第二批**：F 组（匹配权重/策略 UI 化）、B4（花名册范围）；
4. **P2**：G/H 组与正则清单，等有真实痛点再放开。
