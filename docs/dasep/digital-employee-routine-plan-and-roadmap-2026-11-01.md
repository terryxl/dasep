# 数字员工：常驻职责（Routine）落地方案 + 功能开发排序清单

> 日期：2026-11-01
> 关联：`docs/dasep/digital-employee-vs-grokbot-gap-2026-11-01.md`（Grok Bot 差距分析）
> 范围：仅数字员工/团队（`dasep-modules/dasep-employee`）；公共原语才进 common/core/storage。

---

## 0. 本次已完成（基线状态）

| 项 | 状态 | 落点 |
|---|---|---|
| 长期记忆开关 | ✅ 已完成 | `dasep_employee.long_term_memory`（默认 1=开）；创建/编辑向导可关 |
| 记忆注入门控 | ✅ 已完成 | `dasep-desktop/host/dasep-employee-assembly.ts` 的 assemble 补刀按开关决定是否注入 SELF.md / TEAM.md |
| 零成本投影（团队面） | ✅ 已完成 | `employee-state-projection.ts`：任务完成/叫停、会议收会 → 从任务板真源重写 TEAM.md（复用 `renderTeamSummary`，零 token） |

结论：**长期记忆「读」已通电，「写给团队看」已用零成本投影补上**；员工个人面（SELF.md）的**自动蒸馏仍未做**（见 §3 #4）。

---

## 1. Routine 是什么（对齐 Grok Bot）

Grok Bot 的 Routine = **常驻职责**：员工有一个固定岗位职责，按
- **schedule**（每天 8 点 / 每 6 小时）或
- **event**（webhook / 新 issue / 新消息）

自动开始工作 —— **没人发起也能跑**。

dasep 现状：员工只能被「真人发起 / Lead 派单 / mailbox 投喂」触发，**没有主动的定时/事件职责**。这是与 Grok Bot 差距最大的一块（见差距分析「Routines 常驻职责」一行）。

---

## 2. 落地方案（复用现有骨架，不新造轮子）

### 2.1 数据模型（新增表 `dasep_employee_routine`，落 dasep.db）

| 列 | 类型 | 说明 |
|---|---|---|
| `id` | TEXT PK | UUID |
| `employee_id` | TEXT | 承接员工（FK dasep_employee） |
| `team_id` | TEXT NULL | 所属团队（空=个人 routine，不带团队上下文） |
| `name` | TEXT | 职责名（如「每日竞品巡检」） |
| `trigger_kind` | TEXT | `schedule` / `event` |
| `schedule` | TEXT NULL | cron 或 interval（如 `0 8 * * *` / `6h`） |
| `event_key` | TEXT NULL | event 维度：mailbox notice key / webhook key |
| `prompt` | TEXT | 投喂给员工的任务说明（模板，可含 `{{date}}` 等占位） |
| `enabled` | INTEGER | 1=开 |
| `next_run_at` | INTEGER NULL | 下次可触发时刻（调度依据；NULL=立即） |
| `last_run_at` | INTEGER NULL | 上次触发 |
| `run_count` | INTEGER | 累计次数 |
| `max_runs_per_day` | INTEGER | 日配额（护栏） |
| `fail_streak` | INTEGER | 连续失败计数（达阈值自动停用） |
| `created_at` / `updated_at` | INTEGER | |

> 与 `dasep_employee` 同库，级联 `ON DELETE CASCADE`。建表放 `digital-employee-schema.ts`，按现有「幂等补建 + 补列」三步语义。

### 2.2 调度：复用 supervisor 60s tick（关键）

`dasep-modules/dasep-employee/backend/src/index.ts` 里已有 **60s `supervisorTimer`**（SLA 看门狗、S5 容错闭环、mailbox 重投都挂在同一 tick，注释明确「不另建 timer，避免多 timer 竞态」）。

Routine 直接**加一段扫描到同一 tick**：
1. `SELECT * FROM dasep_employee_routine WHERE enabled=1 AND (next_run_at IS NULL OR next_run_at <= now)`；
2. 逐条判定：员工 `disabled` / 会话 `interrupted_at` 非空 → 跳过本 tick（不打断在跑的轮）；
3. 用现有 `sessionService.sendTaskChat` / `sendChat` **投喂 `routine.prompt`**——复用现有会话创建、沙箱边界、工具白名单，**不新开投喂通道**；
4. 更新 `last_run_at` / `next_run_at` / `run_count`（日配额超限 → 停到次日）；
5. 单条异常 → 记 audit + 告警，不阻塞其它 routine；
6. **单例 in-flight 锁**（同 outbox / leadIntent 模式），防下一 tick 重入。

### 2.3 事件触发（R2）

- **event 维度复用 `dasep_mailbox`**：投递 `kind='notice'` 时若匹配某 routine 的 `event_key`，登记一次待触发，由 mailbox 消费者或下一 tick 拾起；
- **webhook** 后续接 connector 时，webhook 先落一条 mailbox notice 即可复用同一判定，**不新增入口**。

### 2.4 护栏（必须，防「自动驾驶失控」）

- 员工 `disabled` / 会话 `interrupted` → 不触发；
- `max_runs_per_day` 日配额；
- 连续失败 `fail_streak >= N` → **自动停用** + 审计告警（对齐 SLA 的「升级人工」口径）；
- routine 产生的任务一律走现有任务板（可观察、可叫停、可 SLA 回收）。

### 2.5 UI（dasep-employee 模块内）

- 员工编辑页新增「常驻职责」区块：列表 + 新增（名称 / 触发方式 / 时间或事件 / 说明 / 开关）；
- 团队页可看「本团队 routine」汇总；
- 运行历史复用 audit / 任务板，**不另建日志表**。

### 2.6 分期（建议）

| 期 | 范围 | 验收 |
|---|---|---|
| **R1（最小可用）** | 仅 `schedule` + supervisor tick + 日配额 + 开关 + 编辑页配置 | 建一条「每天 8 点巡检」，到点自动投喂、产出可看 |
| **R2** | `event` 维度（mailbox notice 匹配）+ 失败自动停用 + 团队汇总视图 | notice 命中即触发；连续失败自动停 |
| **R3** | webhook/connector 事件 +「演示一次→存成 routine」 | 外部事件驱动；教一次变职责 |

---

## 3. 功能开发排序清单（结合差距分析）

| # | 功能 | 优先级 | 现状 | 落点 | 说明 |
|---|---|---|---|---|---|
| 1 | 长期记忆开关 + 注入门控 | ✅ 已完成 | 本次 | employee 模块 | 默认开、可关 |
| 2 | 零成本投影（任务/会议 → TEAM.md） | ✅ 已完成 | 本次 | employee 模块 | 零 token、可重现 |
| 3 | **Routine（常驻职责）** | **P0** | 本期要做 | employee 模块 + supervisor tick | 与 Grok Bot 最大差距 |
| 4 | SELF.md 自动蒸馏（员工个人长期记忆写入） | P1 | 未做 | employee 模块 | 会话/任务结束把「学到什么」写回 SELF.md |
| 5 | user profile 抽取（跨会话用户画像） | P1 | 未做 | employee 模块 | 偏好/技术栈/约定结构化注入 |
| 6 | Bot 间自主接力（非人/Lead 路由） | P1 | 部分（Lead 派单/DAG 已有） | employee 模块 | 员工完成后自主派下一环 |
| 7 | M11 会话维度隔离收尾确认 | P1 | 已分 chat/task/team/test | employee 模块 | 审计遗留：确认是否仍有上下文串味 |
| 8 | Connectors 市场 + `@` 即时挂载 | P2 | 有白名单、无市场 UX | 公共 + 模块 | 工具生态 |
| 9 | Auto Review（模型预审工具调用） | P2 | 无 | 公共 | 审批前模型预判风险 |
| 10 | Presence（idle/thinking/working/blocked/done） | P2 | 有「执行中」指示 | 模块前端 | 「disappearing interface」 |

### 排序理由

- **#3 先做**：本次明确要做，且是「没人也能开始工作」的核心；复用现有 60s tick，改动面可控。
- **#4 / #5 是「越用越懂你」的两条腿**：4 解决「写回」（可先零成本投影），5 解决「画像」。4 能复用 SELF.md + `appendEmployeeNote`，成本低，紧随其后。
- **#6** 建立在已有团队/派单之上，价值高但涉及调度一致性，放 P1 后段。
- **#7** 是审计文档遗留项，先确认再决定是否排期（可能已被 chat/task/team 分 kind 解决）。
- **#8/#9/#10** 属体验/生态层，P2。

---

## 4. 需要你拍板

1. **Routine 首期范围**：R1 只做 `schedule`（建议），还是 `schedule + event` 一起上？
2. **SELF.md 自动蒸馏方式**：先用**零成本投影**（会话/任务结论直接归档），跑通后再上小模型摘要？（建议）
3. **排序确认**：是否按上表、Routine 先上？

