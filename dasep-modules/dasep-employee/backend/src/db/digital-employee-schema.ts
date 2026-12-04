/**
 * 数字员工/团队 schema（dasep_employee / dasep_employee_skill / dasep_employee_capability /
 * dasep_team / dasep_team_member）—— 幂等建表。
 *
 * 库：**应用业务库** `~/.dasep/storage/dasep.db`（getDbRoot()，与 dasep_skill / dasep_automation
 * 同库，随「全局数据根目录」设置移动）—— 不是 DSH 的 main.db（那里只有 dasep_ 元数据表）。
 * 员工 skill 引用 dasep_skill.name（同库），DAO 层做引用硬拒（skill 未安装/未启用 → 拒）；
 * 不在 DDL 上设跨表 FK 到 dasep_skill，避免建表顺序依赖，运行时由 DAO 校验。
 *
 * 表内 FK（employee/team 之间）由本文件 DDL 承担（ON DELETE CASCADE / SET NULL），
 * SqliteAppDb.open 已开 `PRAGMA foreign_keys = ON`，级联生效。
 */
import type { IAppDb } from '@dasep-ai/common'
import { ensureTicketSchema } from './ticket-schema.ts'

/** 幂等建表/建索引（CREATE TABLE IF NOT EXISTS）；连接级 PRAGMA 由 SqliteAppDb.open 负责。
 *  主键 = UUID（TEXT 列，业务创建由 DAO 生成 randomUUID）；外键全经 UUID 关联
 *  （employee_id / lead_employee_id / mailbox.sender 等均为员工 UUID；team_member.user_id 为真人 userId）。 */
export const DIGITAL_EMPLOYEE_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_employee (
    id                TEXT    NOT NULL,                          -- UUID 主键（系统生成，不可改）
    name              TEXT    NOT NULL,                          -- 展示名/业务唯一键（永久不复用，见 dasep_roster_name）
    nickname          TEXT,                                      -- 昵称（2026-10-30：与 name 同行展示，聊天里可直接喊；不参与唯一性）
    role              TEXT,                                      -- 角色描述
    persona           TEXT,                                      -- 人设提示词
    model             TEXT    NOT NULL DEFAULT '',               -- 员工模型 provider:modelId（对齐 DSH ModelSelection）；空=未设置→用「模型与智能」默认模型
    credential_scope  TEXT,                                      -- 引用凭据 scope（最小权限）
    sandbox_mode      TEXT    NOT NULL DEFAULT 'workspace-write',
    memory_scope      TEXT,
    context_mode      TEXT    NOT NULL DEFAULT 'fresh',
    -- P2-1（2026-11-03）：context_mode 为**预留列**——历史上曾作为「上下文模式」开关的存储，
    -- 但勘察确认全链无任何行为消费者（DSH 侧 0 命中；仅在提示词设置段写一行假文案）。
    -- 列保留以兼容既有员工数据，装配链/向导均不再读它；未来若落地真实历史窗口语义可复用此列。
    -- 与 long_term_memory（跨会话长期状态注入）正交。
    -- 长期记忆开关（2026-11-01）：1=开（默认，数字员工类默认开启），0=关。
    -- 开启时装配链注入 SELF.md / TEAM.md（跨会话长期状态）；关闭时只读当前会话历史。
    long_term_memory  INTEGER NOT NULL DEFAULT 1,
    status            TEXT    NOT NULL DEFAULT 'active',         -- active / disabled
    disabled_at       INTEGER,                                   -- 停用时刻（ms；NULL=启用中）。回复回写据此判断「这一轮是否停用前开始的」
    market_template_id TEXT,                                      -- S27：采纳来源模板（dasep_employee_market.id，可空；不设 FK 避免建表顺序依赖，DAO 校验）
    kind              TEXT    NOT NULL DEFAULT 'worker',         -- P1(S29)：worker=普通员工 / lead=管家（当前仅系统内置 Lead 使用）
    is_builtin        INTEGER NOT NULL DEFAULT 0,                -- P1(S29)：1=系统内置（不可删除，可停用；防 ensureBuiltinLead 重建冲突）
    capability_tags   TEXT    NOT NULL DEFAULT '[]',             -- P4(S32)：语义技能标签 JSON 数组（选人匹配用；非工具名白名单）
    avatar            TEXT,                                      -- 头像 id（前端头像目录稳定键，如 'a01'；NULL=未设置→按名字映射/默认头像渲染）
    created_at        INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    updated_at        INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    PRIMARY KEY (id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS dasep_employee_skill (
    employee_id  TEXT    NOT NULL REFERENCES dasep_employee(id) ON DELETE CASCADE,   -- 员工 UUID
    skill_id     TEXT    NOT NULL,                               -- 引用 dasep_skill.name（同库）；DAO 引用硬拒
    PRIMARY KEY (employee_id, skill_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS dasep_employee_capability (
    employee_id  TEXT    NOT NULL REFERENCES dasep_employee(id) ON DELETE CASCADE,   -- 员工 UUID
    tool_name    TEXT    NOT NULL,
    PRIMARY KEY (employee_id, tool_name)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS dasep_team (
    id               TEXT    NOT NULL,                           -- UUID 主键（系统生成，不可改）
    name             TEXT    NOT NULL,                           -- 展示名/业务唯一键（永久不复用）
    lead_employee_id TEXT    REFERENCES dasep_employee(id) ON DELETE SET NULL,       -- 员工 UUID
    routing_policy   TEXT    NOT NULL DEFAULT '{}',              -- JSON
    meeting_policy   TEXT    NOT NULL DEFAULT '{}',              -- JSON
    quota            TEXT    NOT NULL DEFAULT '{}',              -- JSON
    sandbox_mode     TEXT,                                       -- 团队默认档（只收窄）
    credential_scope TEXT,
    workspace_path   TEXT,                                       -- 2026-10-29：团队工作空间（任务会话 cwd / 沙箱边界）
    avatar           TEXT,                                       -- 团队头像 id（前端头像目录稳定键，如 'a37'；NULL=未设置→按名字哈希取群头像渲染）
    team_prompt      TEXT,                                       -- 群级提示词（2026-11-25）：本群设定的正文；NULL/空 = 不注入
    team_prompt_version INTEGER NOT NULL DEFAULT 0,              -- 群设定的版本号：内容真变更时 +1（审计/复盘定位「这轮按哪版执行」）
    created_at       INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    updated_at       INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    PRIMARY KEY (id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS dasep_team_member (
    team_id     TEXT    NOT NULL REFERENCES dasep_team(id) ON DELETE CASCADE,         -- 团队 UUID
    member_type TEXT    NOT NULL CHECK (member_type IN ('employee','human')),
    employee_id TEXT    REFERENCES dasep_employee(id) ON DELETE CASCADE,             -- 员工 UUID
    user_id     TEXT,                                            -- 真人 → dasep 通讯录 userId
    team_role   TEXT,                                             -- 团队内角色名（线下推广/市场负责人…）
    CHECK ((member_type = 'employee' AND employee_id IS NOT NULL AND user_id IS NULL)
        OR (member_type = 'human'    AND user_id     IS NOT NULL AND employee_id IS NULL))
);

-- 成员唯一性用 partial unique index（普通 UNIQUE 含 NULL 列时对 NULL 互不冲突，拦不住同员工/同真人重复入组）
CREATE UNIQUE INDEX IF NOT EXISTS ux_dasep_team_member_employee
    ON dasep_team_member (team_id, employee_id) WHERE employee_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_dasep_team_member_human
    ON dasep_team_member (team_id, user_id) WHERE user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_dasep_emp_skill   ON dasep_employee_skill (skill_id);
CREATE INDEX IF NOT EXISTS idx_dasep_team_member ON dasep_team_member (team_id, member_type);
`

/**
 * G1（2026-11-01）常驻职责（Routine）—— 对标 Grok Bot 的 routine：
 * 「一个有固定岗位的同事，没人发话也会按点/按事件自己开始干活」。
 *
 * 两条触发路：
 *   - `schedule`：按频率（Frequency 契约，与 dasep_automation 同一份语义）醒来，
 *     `next_run_at` 由 `@dasep-ai/common` 的 `computeNextRunAt` 算出并落库；
 *   - `event`：由业务收口点投递事件（任务完成 / 叫停 / 会议收会）到 dasep_employee_routine_event，
 *     下一轮巡检按 `event_kind` 匹配后唤醒。
 *
 * 为什么触发方式放在同一张表的两列，而不是两张表：它们共享「给谁干、干什么、开没开、
 * 跑了多少次」全部字段，差别只在「什么时候被叫醒」。拆表会让列表页/启停逻辑全写两遍。
 */
export const EMPLOYEE_ROUTINE_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_employee_routine (
    id             TEXT    NOT NULL,                          -- UUID 主键（系统生成）
    employee_id    TEXT    NOT NULL REFERENCES dasep_employee(id) ON DELETE CASCADE,  -- 归属员工 UUID
    team_id        TEXT    REFERENCES dasep_team(id) ON DELETE SET NULL,              -- 可选：职责所属团队（事件按团队过滤）
    name           TEXT    NOT NULL,                          -- 职责名（如「每天早上出选题」）
    prompt         TEXT    NOT NULL,                          -- 唤醒时投给员工的指令（完整一句话，不是人设）
    trigger_type   TEXT    NOT NULL DEFAULT 'schedule' CHECK (trigger_type IN ('schedule','event')),
    frequency_json TEXT,                                      -- schedule：Frequency 契约 JSON（mode/kind/time/weekdays/...）
    validity_json  TEXT,                                      -- schedule：Validity 合约 JSON（longTerm/start/end）
    event_kind     TEXT,                                      -- event：task.completed / task.cancelled / meeting.closed
    enabled        INTEGER NOT NULL DEFAULT 1,                -- 1=启用（会被叫醒）/ 0=暂停
    next_run_at    INTEGER,                                   -- schedule：下次触发时刻（ms；NULL=未排期/不再调度）
    last_run_at    INTEGER,                                   -- 最近一次实际触发时刻（ms）
    run_count      INTEGER NOT NULL DEFAULT 0,                -- 累计触发次数
    last_error     TEXT,                                      -- 最近一次失败的归因（null=上次成功）
    created_at     INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    updated_at     INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    PRIMARY KEY (id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_dasep_emp_routine_employee ON dasep_employee_routine (employee_id, enabled);
CREATE INDEX IF NOT EXISTS idx_dasep_emp_routine_due      ON dasep_employee_routine (enabled, next_run_at);

-- 职责事件队列：业务收口点（任务完成/叫停、会议收会）**先落盘再分发**。
-- 直接同步触发会在收口事务里调模型投喂，一旦 DSH 抖动就把业务动作带崩；
-- 落盘后由巡检 tick 消费，失败可重试，且天然去重（不依赖「上次扫到哪」）。
CREATE TABLE IF NOT EXISTS dasep_employee_routine_event (
    id            TEXT    NOT NULL,                           -- UUID 主键
    kind          TEXT    NOT NULL,                           -- 事件类型（与 routine.event_kind 对应）
    team_id       TEXT,                                       -- 事件所属团队（职责按团队过滤；可空）
    ref_id        TEXT,                                       -- 事件主体 id（任务 UUID / 会议 UUID）
    title         TEXT,                                       -- 事件主体标题（拼进唤醒文案，让人一眼知道为什么醒）
    detail_json   TEXT,                                       -- 非敏感补充信息 JSON
    status        TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','dispatched','skipped')),
    attempts      INTEGER NOT NULL DEFAULT 0,                 -- 分发尝试次数（毒丸事件达上限转 skipped）
    last_error    TEXT,
    created_at    INTEGER NOT NULL,                           -- 显式毫秒
    dispatched_at INTEGER,
    PRIMARY KEY (id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_dasep_emp_routine_event_pending ON dasep_employee_routine_event (status, created_at);
`

/**
 * 数字员工市场（S27）：市场商品表（bundled 模板 / 未来 cloud 云端拉取）。
 * 商品 ≠ 员工：商品是「模板」，客户采纳后复制模板字段创建自己的数字员工（dasep_employee，
 * 记录 market_template_id 溯源）。主键 UUID；name 商品内唯一。
 */
export const EMPLOYEE_MARKET_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_employee_market (
    id                   TEXT    NOT NULL,                          -- UUID 主键
    name                 TEXT    NOT NULL,                          -- 商品名（如「网络推广」），采纳时作为员工名起点
    role                 TEXT,                                      -- 角色职责
    persona              TEXT,                                      -- 人设提示词（模板）
    model                TEXT    NOT NULL DEFAULT '',               -- 模板默认模型（'' = 跟随装配默认）
    capability_allowlist TEXT    NOT NULL DEFAULT '[]',             -- JSON 数组（能力白名单：工具名）
    capability_tags      TEXT    NOT NULL DEFAULT '[]',             -- P4(S32) JSON 数组（语义技能标签：选人匹配用）
    description          TEXT,
    source               TEXT    NOT NULL DEFAULT 'bundled',        -- bundled（内置，config json）/ cloud（云端拉取，后续）
    created_at           INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    updated_at           INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    PRIMARY KEY (id)
) WITHOUT ROWID;

CREATE UNIQUE INDEX IF NOT EXISTS ux_dasep_employee_market_name ON dasep_employee_market (name);
CREATE INDEX IF NOT EXISTS idx_dasep_employee_market_source ON dasep_employee_market (source);
`

/**
 * 团队 roster 名字占用表（S9「名字永久不复用」，仿 agent-team roster）：
 * employee / team 一经创建并删除，原名永久占用，同 kind 下同名不得重建
 * （防历史消息/会话错配到新主体）。删除方登记，创建方校验。
 */
export const ROSTER_NAME_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_roster_name (
    kind       TEXT    NOT NULL CHECK (kind IN ('employee','team')),
    name       TEXT    NOT NULL,
    id         TEXT    NOT NULL,                       -- 占用方 id（溯源；同名自身更新允许）
    claimed_at INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    PRIMARY KEY (kind, name)
) WITHOUT ROWID;
`

/**
 * 持久 mailbox（S11 员工间消息，照 agent-team 0.1.7 语义自建）：
 * queued 先落盘再投递（不丢）；queued − delivered = 待重投（崩溃恢复）；
 * 投递幂等（不重）。单收件方粒度，无需 delivery 去重表——state 变迁即恢复判定。
 */
export const MAILBOX_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_mailbox (
    id           TEXT    NOT NULL,                     -- 消息唯一 id（mailbox-<uuid>）
    mailbox      TEXT    NOT NULL,                     -- 收件方（员工 id；团队 mailbox 用 team:<teamId> 预留）
    sender       TEXT    NOT NULL,                     -- 发件方（员工 id；真人用 user:<userId>）
    kind         TEXT    NOT NULL DEFAULT 'chat' CHECK (kind IN ('chat','task','notice')),
    payload      TEXT    NOT NULL,                     -- JSON 消息体（字节≤65536，DAO 校验）
    state        TEXT    NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','delivered')),
    created_at   INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    delivered_at INTEGER,
    delivery_claimed_at INTEGER,
    delivery_attempts    INTEGER NOT NULL DEFAULT 0,   -- P2-2：投递重试计数（毒丸消息上限转死信）
    dead_letter          INTEGER NOT NULL DEFAULT 0,   -- P2-2：1 = 已转死信（停止重投）
    dead_letter_at       INTEGER,                      -- P2-2：转死信时间戳（ms）
    next_retry_at        INTEGER,                      -- T3：下次可重投时间戳（ms；NULL = 立即可重投；未到期消息被恢复循环跳过）
    PRIMARY KEY (id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_dasep_mailbox_queue ON dasep_mailbox (mailbox, state, created_at);
`

/**
 * 员工 ↔ DSH 会话映射表（S6 装配）：独立常量 —— 已建过五表的库升级时单独补建
 * （ensure 主判定只看 dasep_employee，历史库不会重跑整段 DDL）。
 * 可继续语义：chat/open 幂等复用同维度的 active 会话；closed 后重新 create。
 */
export const EMPLOYEE_SESSION_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_employee_session (
    employee_id    TEXT    NOT NULL REFERENCES dasep_employee(id) ON DELETE CASCADE,
    session_id     TEXT    NOT NULL,                                -- DSH 会话全键 session-<uuid>，唯一
    chat_kind      TEXT    NOT NULL DEFAULT 'chat'                  -- chat 单聊 / test 试聊 / team 团队上下文 / task 任务会话
                   CHECK (chat_kind IN ('chat','test','team','task')),
    session_key    TEXT    NOT NULL DEFAULT '',                     -- S37 会话子键：task 维度存 taskId（每任务一条独立会话）；
                                                                    -- 其余维度恒 ''（一个维度一条 active，旧语义不变）
    status         TEXT    NOT NULL DEFAULT 'active'                -- active / closed
                   CHECK (status IN ('active','closed')),
    interrupted_at INTEGER,                                         -- S21 叫停标记（NULL=未中断；时间戳=真人/Lead 叫停，执行方暂停当前轮）
    cwd            TEXT,                                            -- 2026-10-29：建会话时实际使用的 cwd（=沙箱可写边界）。
                                                                    -- 记下来才能判定「团队工作空间改过、这条会话还留在旧目录」。
    created_at     INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    last_active_at INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    -- 会话标题（隔离落地：员工会话的 user_title 只存 dasep.db，host dasep-meta 按员工映射分流到此列）
    user_title     TEXT,
    -- P0-4 会话生命周期计数（2026-10-31）：重构会话的触发依据，重开后清零。
    -- turn_count = 投进这条会话的轮次；task_count = 这条会话期间完成的任务数。
    turn_count     INTEGER NOT NULL DEFAULT 0,
    task_count     INTEGER NOT NULL DEFAULT 0,
    -- 最近一次「自动重构」的元信息（2026-10-31，JSON）：{from,trigger,threshold,turns,tasks,at}
    -- 重构常常发生在后台投喂路径（用户不在页面），所以必须落库——否则用户下次打开看不到任何提示。
    -- 普通新建 / 手动「新开会话」写 NULL（那不是自动重构，不该提示）。
    rebuild_info   TEXT,
    PRIMARY KEY (employee_id, chat_kind, session_key),
    UNIQUE (session_id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_dasep_emp_session_by_session ON dasep_employee_session (session_id);
`

/**
 * S37 迁移脚本（历史库专用）：给 dasep_employee_session 加 `session_key` 列，并把主键
 * 从 `(employee_id, chat_kind)` 扩成 `(employee_id, chat_kind, session_key)` —— 否则
 * `task` 维度下一个员工只能有一条 active 会话，「每次任务独立会话」无从表达。
 *
 * **为什么必须重建表**：SQLite 的 ALTER TABLE 只能加列，**改不了主键**，也没有
 * `ALTER TABLE ... DROP CONSTRAINT`。标准做法就是「旧表改名 → 按新 DDL 建表 → 拷数据 → 删旧表」。
 *
 * 安全性：
 *  - 旧表是 `WITHOUT ROWID`，但**没有任何表引用它**（外键是它指向 `dasep_employee`），
 *    改名不会破坏别人的引用；旧表自带的索引随 `DROP TABLE` 一起消失，由新 DDL 重建；
 *  - 存量行的 `session_key` 一律补 `''`，旧语义（chat/test/team 一维度一条）完全不变；
 *  - 整段包在一次 exec 里，中途断电最多留下 `..._old` 残表，下次启动因
 *    `PRAGMA table_info` 查不到 session_key 会**重跑**（先 DROP 残表）→ 幂等自愈。
 */
export const EMPLOYEE_SESSION_MIGRATE_V2_SQL = `DROP TABLE IF EXISTS dasep_employee_session_old_v2;

ALTER TABLE dasep_employee_session RENAME TO dasep_employee_session_old_v2;

${EMPLOYEE_SESSION_SCHEMA_SQL}

INSERT INTO dasep_employee_session
    (employee_id, session_id, chat_kind, session_key, status, interrupted_at, created_at, last_active_at)
SELECT employee_id, session_id, chat_kind, '', status, interrupted_at, created_at, last_active_at
FROM dasep_employee_session_old_v2;

DROP TABLE dasep_employee_session_old_v2;
`

/** S13 共享任务板（照 agent-team「共享任务板」语义：任务=完整版本化快照、blockedBy DAG、CAS revision）。
 *  主键 = UUID（系统生成）；外键（team_id / owner_id）全 UUID 关联。 */
export const TASK_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_task (
    id            TEXT    NOT NULL,                          -- UUID 主键（系统生成，不可改）
    team_id       TEXT    NOT NULL REFERENCES dasep_team(id) ON DELETE CASCADE,   -- 团队 UUID
    title         TEXT    NOT NULL,                          -- 任务标题
    description   TEXT,                                      -- 任务描述
    status        TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','in_progress','completed','cancelled','dead_letter')),  -- 2026-11-07 终态分离：cancelled/dead_letter 不再伪装成 completed
    owner_id      TEXT    REFERENCES dasep_employee(id) ON DELETE SET NULL,       -- 员工 UUID（claim/Lead 分配后；completed 保留作完成记录）
    blocked_by    TEXT    NOT NULL DEFAULT '[]',             -- JSON：前置任务 id（UUID）列表 → DAG
    write_scopes  TEXT    NOT NULL DEFAULT '[]',             -- JSON：写作用域（重叠警告预留）
    revision      INTEGER NOT NULL DEFAULT 1,                -- CAS 版本号（每次变更 +1）
    checkpoint    TEXT,                                      -- S16 JSON：执行检查点（进度/断点续跑信息；null=无）
    retry_count   INTEGER NOT NULL DEFAULT 0,                -- S16 失败重试计数（taskProgress failed 时 +1）
    last_error    TEXT,                                      -- S16 最近一次失败归因（瞬态可重试 vs 业务失败不重试）
    source_key    TEXT,                                      -- 幂等来源键（2026-10-29：(team_id, source_key) 唯一；NULL=无幂等键）
    cancelled_at  INTEGER,                                   -- 叫停时刻（2026-11-07 起 status 直接落 'cancelled'；本列保留兼容旧数据与旧 UI）
    created_at    INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    updated_at    INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    -- 2026-11-07 心跳拆分：SLA 只盯 activity_at（任何产出/回话/进度上报都刷），
    -- state_changed_at 只记 status 真的变化（审计用）。两者旧库都由 updated_at 回填。
    activity_at   INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    state_changed_at INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    claimed_at    INTEGER,                                     -- S34 助理：进入 in_progress 的时刻（心跳起点）；release 时置 NULL
    sla_state     TEXT,                                         -- S34：最近一次 SLA 评级（ok/stale/overdue；NULL=未评估）
    dead_letter   INTEGER NOT NULL DEFAULT 0,                   -- S35 容错闭环：死信标记（1=重试耗尽/业务失败，需人工介入；0=否）
    reclaim_count INTEGER NOT NULL DEFAULT 0,                   -- F5：SLA 回收次数（达 maxReclaims 升级人工）
    last_reclaimed_at INTEGER,                                  -- F5：最近一次回收时刻（冷却基准）
    last_reclaim_owner_id TEXT,                                 -- F5：回收时的负责人（冷却只约束这个人）
    review_state  TEXT,                                        -- 2026-11-01 交付验收：NULL=无需验收(=直接完成) / submitted=待验收 / accepted=通过 / rejected=打回
    submitted_at  INTEGER,                                     -- 交付时刻（NULL=未交付；打回后清空，重新计时）
    reviewed_at   INTEGER,                                     -- 验收时刻（人工点头或超时自动通过）
    reviewed_by   TEXT,                                        -- 验收人：user:<uuid> / employee:<uuid> / system:timeout
    review_note   TEXT,                                        -- 验收意见（打回时是原因，会转给员工）
    result_summary TEXT,                                      -- 2026-11-09 交付小结：员工交付时写的产出物/结论/交付位置（release 清空、打回保留）
    pending_nudge_at INTEGER,                                  -- 2026-11-09 待认领催办时刻（pending 老化提醒的节流基准；NULL=未催过）
    dispatch_state TEXT,                                       -- 2026-11-01 派发确认：NULL=无需确认/已放行 / proposed=待真人确认 / approved=已放行 / rejected=被驳回
    ask_state     TEXT,                                        -- 2026-11-01 求助等待：NULL=未在等答复 / waiting=已挂起等答复（SLA 暂停计时）
    ask_question  TEXT,                                        -- 求助正文（原样给答复方看；答复后清空）
    asked_at      INTEGER,                                     -- 求助时刻（ms epoch；答复时按这段时长顺延 claimed_at）
    asked_to      TEXT,                                        -- 被问对象：lead=已投给团队 Lead / human=降级给真人（真人不答就真卡住）
    origin_kind   TEXT,                                        -- 2026-11-04 任务↔会话隔离：来源会话种类 chat/team/task（NULL=人工任务板建的）
    origin_key    TEXT,                                        -- 2026-11-04 来源会话键：chat=员工 id / team=teamId / task=taskId（与 origin_kind 配对）
    delegate_kind TEXT,                                        -- 2026-11-22 转派/协办：forward=被转派 / assist=协办子任务（NULL=普通任务）
    parent_task_id TEXT,                                       -- 2026-11-22 协办子任务指向的原任务 id（forward 不挂）
    delegated_from_owner_id TEXT,                              -- 2026-11-22 最近一次转派前的负责人（forward 用；UI 标「由 X 转交」）
    assign_source TEXT,                                        -- 2026-12-01 指派来源：human-direct=真人群聊@ / human-board=真人任务板 / employee=管家或数字员工（NULL=存量）
    source_ref_task_ids TEXT NOT NULL DEFAULT '[]',            -- 2026-12-03 群聊 # 历史任务引用的材料溯源 id（JSON 数组，不是执行依赖）
    PRIMARY KEY (id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_dasep_task_team ON dasep_task (team_id, status);
CREATE INDEX IF NOT EXISTS idx_dasep_task_owner ON dasep_task (owner_id);
-- SLA 扫描按 (status, activity_at) 升序取最久没动静的任务（心跳列独立后不再复用 updated_at）。
CREATE INDEX IF NOT EXISTS idx_dasep_task_activity ON dasep_task (status, activity_at);
-- 待验收扫描（超时自动通过 + 面板列表）：只索引待验收那一小撮，不占正常任务的成本。
CREATE INDEX IF NOT EXISTS idx_dasep_task_review ON dasep_task (submitted_at) WHERE review_state = 'submitted';
-- 待派发扫描（2026-11-01）：派发确认开着时，Lead 拆完的任务先在 proposed 等着，这条索引只覆盖那一小撮。
CREATE INDEX IF NOT EXISTS idx_dasep_task_dispatch ON dasep_task (created_at) WHERE dispatch_state = 'proposed';
-- 求助等待扫描（2026-11-01）：等待中的任务永远很少，超时兜底与面板都只碰这一小撮。
CREATE INDEX IF NOT EXISTS idx_dasep_task_ask ON dasep_task (asked_at) WHERE ask_state = 'waiting';
-- 幂等建任务：同团队同来源键只允许一条（NULL 不参与唯一约束 → 人工任务可重名）。
CREATE UNIQUE INDEX IF NOT EXISTS uq_dasep_task_source ON dasep_task (team_id, source_key) WHERE source_key IS NOT NULL;
`

/**
 * 任务执行历史（2026-11-26，用户口径「认领后应该有每次的执行历史」）。
 *
 * 为什么单独一张表：`checkpoint` / `last_error` 是**单值字段**，新一轮一写就把上一轮痕迹盖掉；
 * 想回答「这任务跑过几次、每次谁跑的、哪条会话、为什么失败、最后一次是不是重试」，
 * 只能靠 append-only 的历史行。任务本身仍以 `retry_count` 记累计失败次数（状态机口径不变）。
 *
 * 一行 = 一次执行（从认领/重试开工到这一轮结束）；`ended_at IS NULL` = 还在跑。
 * 不建外键：任务被删后历史留下仍有排查价值（前端按 task_id 查，自然查不到就不再展示）。
 */
export const TASK_ATTEMPT_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_task_attempt (
    id           TEXT    NOT NULL,                              -- UUID 主键
    task_id      TEXT    NOT NULL,                              -- 任务 UUID
    employee_id  TEXT,                                          -- 当次执行负责人（NULL=人工/系统）
    session_id   TEXT,                                          -- 当次执行的 DSH 会话（点进「模型调用过程」用）
    attempt_no   INTEGER NOT NULL,                              -- 同任务内第几次执行（1 起）
    started_at   INTEGER NOT NULL,                              -- 开工时刻（ms epoch）
    ended_at     INTEGER,                                       -- 结束时刻（NULL=还在跑）
    outcome      TEXT,                                          -- NULL=running / ok / error / stopped / truncated
    error        TEXT,                                          -- 失败原因（原样给前端展示）
    source       TEXT    NOT NULL DEFAULT 'claim',               -- claim=认领开工 / retry=自动重试 / redispatch=重派
    PRIMARY KEY (id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_dasep_task_attempt_task ON dasep_task_attempt (task_id, started_at);
`

/**
 * V3 迁移（2026-11-07，历史库专用）：一次重建同时完成两件事 ——
 *   ① `status` 的 CHECK 放宽到 5 值，把「叫停 / 死信」从 `completed` 里分出来；
 *   ② 补 `activity_at` / `state_changed_at` 两个心跳列。
 *
 * **为什么必须重建表**：SQLite 的 ALTER TABLE 只能加列，改不了 CHECK 约束；而
 * `CREATE TABLE` 里带非常量 DEFAULT（strftime）的新列也无法通过 ADD COLUMN 补进老表。
 * 范式照抄 `EMPLOYEE_SESSION_MIGRATE_V2_SQL`：旧表改名 → 新 DDL 建表 → 全列拷数据 → 删旧表。
 *
 * 数据保全：
 *  - 显式列出全部列，旧值一列不丢；`activity_at` / `state_changed_at` 由 `updated_at` 回填；
 *  - 旧「叫停」行（completed + cancelled_at 非空）转成 `status='cancelled'`；
 *  - 旧死信行（dead_letter=1 且还在 pending/in_progress）转成 `status='dead_letter'`；
 *  - 其余 status 原样搬迁，`cancelled_at` 列保留（旧前端仍靠它渲染，不冲突）。
 *
 * ⚠️ 索引不能在建新表那一刻就靠 `IF NOT EXISTS` 补：旧表刚被 RENAME，同名索引还挂在旧表上，
 * 会被判定为「已存在」而跳过；等 DROP 旧表后这些索引随旧表一起消失。所以末尾显式重建一次。
 * 中断自愈由 `ensureDigitalEmployeeSchema` 里的 `_old_v3` 残表分支负责（见下方）。
 */
export const TASK_MIGRATE_V3_SQL = `DROP TABLE IF EXISTS dasep_task_old_v3;

ALTER TABLE dasep_task RENAME TO dasep_task_old_v3;

${TASK_SCHEMA_SQL}

INSERT INTO dasep_task (
    id, team_id, title, description, status, owner_id, blocked_by, write_scopes, revision,
    checkpoint, retry_count, last_error, source_key, cancelled_at, claimed_at, sla_state,
    dead_letter, reclaim_count, last_reclaimed_at, last_reclaim_owner_id, review_state,
    submitted_at, reviewed_at, reviewed_by, review_note, dispatch_state, ask_state,
    ask_question, asked_at, asked_to, origin_kind, origin_key, created_at, updated_at,
    activity_at, state_changed_at
)
SELECT
    id, team_id, title, description,
    CASE
        WHEN status = 'completed' AND cancelled_at IS NOT NULL THEN 'cancelled'
        WHEN dead_letter = 1 AND status IN ('pending','in_progress') THEN 'dead_letter'
        ELSE status
    END,
    owner_id, blocked_by, write_scopes, revision,
    checkpoint, retry_count, last_error, source_key, cancelled_at, claimed_at, sla_state,
    dead_letter, reclaim_count, last_reclaimed_at, last_reclaim_owner_id, review_state,
    submitted_at, reviewed_at, reviewed_by, review_note, dispatch_state, ask_state,
    ask_question, asked_at, asked_to, origin_kind, origin_key, created_at, updated_at,
    updated_at, updated_at
FROM dasep_task_old_v3;

DROP TABLE dasep_task_old_v3;

CREATE INDEX IF NOT EXISTS idx_dasep_task_team ON dasep_task (team_id, status);
CREATE INDEX IF NOT EXISTS idx_dasep_task_owner ON dasep_task (owner_id);
CREATE INDEX IF NOT EXISTS idx_dasep_task_activity ON dasep_task (status, activity_at);
CREATE INDEX IF NOT EXISTS idx_dasep_task_review ON dasep_task (submitted_at) WHERE review_state = 'submitted';
CREATE INDEX IF NOT EXISTS idx_dasep_task_dispatch ON dasep_task (created_at) WHERE dispatch_state = 'proposed';
CREATE INDEX IF NOT EXISTS idx_dasep_task_ask ON dasep_task (asked_at) WHERE ask_state = 'waiting';
CREATE UNIQUE INDEX IF NOT EXISTS uq_dasep_task_source ON dasep_task (team_id, source_key) WHERE source_key IS NOT NULL;
`

/** S19 团队会议室：会议主表（transcript 分表承载；meetingPolicy 快照；close 产纪要）。 */
export const MEETING_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_meeting (
    id             TEXT    NOT NULL,                          -- UUID 主键（系统生成）
    team_id        TEXT    NOT NULL REFERENCES dasep_team(id) ON DELETE CASCADE,   -- 团队 UUID
    title          TEXT    NOT NULL,
    agenda         TEXT    NOT NULL,
    status         TEXT    NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
    round          INTEGER NOT NULL DEFAULT 1,                -- 当前轮次（≥1；advanceRound +1）
    meeting_policy TEXT    NOT NULL DEFAULT '{}',             -- JSON MeetingPolicy 快照
    summary        TEXT,                                      -- JSON MeetingSummary（close 后产出）
    created_at     INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    closed_at      INTEGER,
    PRIMARY KEY (id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_dasep_meeting_team ON dasep_meeting (team_id, status);
`

/** S19 会议发言 transcript（seq 单调；speaker 员工 UUID / 真人 user:<uuid>）。 */
export const MEETING_TRANSCRIPT_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_meeting_transcript (
    id           TEXT    NOT NULL,                            -- UUID 主键（系统生成）
    meeting_id   TEXT    NOT NULL REFERENCES dasep_meeting(id) ON DELETE CASCADE,   -- 会议 UUID
    seq          INTEGER NOT NULL,                            -- 发言序号（会议内单调，1 起）
    round        INTEGER NOT NULL,                            -- 所在轮次
    speaker_kind TEXT    NOT NULL CHECK (speaker_kind IN ('employee','human')),
    speaker_id   TEXT    NOT NULL,                            -- 员工 UUID 或 user:<uuid>
    speaker_name TEXT    NOT NULL,
    content      TEXT    NOT NULL,
    created_at   INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    PRIMARY KEY (id),
    UNIQUE (meeting_id, seq)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_dasep_meeting_transcript ON dasep_meeting_transcript (meeting_id, seq);
`
export const CHAT_MESSAGE_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_chat_message (
    id          TEXT    NOT NULL,                          -- UUID 主键（系统生成）
    team_id     TEXT    NOT NULL REFERENCES dasep_team(id) ON DELETE CASCADE,   -- 团队 UUID
    sender_kind TEXT    NOT NULL CHECK (sender_kind IN ('employee','human')),  -- 发件人类型
    sender_id   TEXT    NOT NULL,                          -- 员工 UUID 或 user:<uuid>（真人）
    sender_name TEXT    NOT NULL,                          -- 发件人显示名快照
    content     TEXT    NOT NULL,                          -- 正文（≤2000 字）
    task_ids    TEXT,                                      -- 本批任务 id（JSON 数组；仅 task_assign 派发播报有，聊天卡片用）
    model_json  TEXT,                                      -- 本轮模型请求摘要（JSON；员工自然语言回复有，其余/老库 NULL，见 chat/modelRequest.ts）
    created_at  INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    PRIMARY KEY (id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_dasep_chat_team ON dasep_chat_message (team_id, created_at);
`

/**
 * P1-0：会话维度消息镜像表（存储选型方案 A —— SQLite 收口读/审计/检索权威，写入双写）。
 *
 * 语义：员工**会话维度**（单聊 chat / 任务 task / 群维度 team 子会话）的投喂与回复消息，
 * 在 DSH 受理后镜像落此表；读/审计/检索只走 SQLite（P1-1 检索的数据源）。
 * 边界：
 *   - 群聊**聊天室**消息仍以 `dasep_chat_message` 为权威（S11，不双写 DSH），不进本表；
 *   - DSH JSONL 仍是 DSH 会话内部实现（续聊/compaction 摘要替换），本表只记「投喂视角」消息；
 *   - seq = 会话内严格递增序号（游标用；同毫秒连续写入也分先后，见 session-message-store）；
 *   - 删除联动：会话映射摘除（removeTeamSessions 等）时随 session_id 一并清理本表。
 */
export const SESSION_MESSAGE_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_session_message (
    id         TEXT    NOT NULL,                          -- UUID 主键（系统生成）
    session_id TEXT    NOT NULL,                          -- DSH 会话全键（= dasep_employee_session.session_id）
    role       TEXT    NOT NULL CHECK (role IN ('user','assistant','system','tool')),  -- 消息角色
    content    TEXT    NOT NULL,                          -- 正文
    sender     TEXT,                                      -- 发送方（employee:<id> / user:<uuid> / system；NULL = 未知）
    seq        INTEGER NOT NULL,                          -- 会话内严格递增序号（游标排序键）
    created_at INTEGER NOT NULL,                          -- 显式毫秒（nextTs 语义）
    PRIMARY KEY (id),
    UNIQUE (session_id, seq)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_dasep_session_msg ON dasep_session_message (session_id, seq);
`

/**
 * 单聊「零模型本地应答」记录表（2026-11-12，实现层 db/dm-reply-store.ts）。
 *
 * 为什么需要它：单聊渲染完全由 DSH 事件流驱动，而问候类（`classifyIntent` → greeting）
 * 等确定性应答**不提交 `session/prompt`**（不烧模型是对的），DSH 里因此没有这一轮 ——
 * 此前前端只用本地 state 回显（`ChatPanel#greetingEcho`），页面切走再回来/刷新就没了。
 *
 * 语义边界：
 *   - 只存「零模型」这类没有 DSH 对应事件的轮次（user 原话 + 本地应答文本）；
 *     真正走模型的轮次仍以 DSH 会话为唯一真源，不写本表（避免双份历史）。
 *   - employee_id 级归属：单聊主线会话会被 DSH 按轮次阈值重建（sessionId 变化不丢历史），
 *     所以按员工归属而不是按 sessionId。
 *   - chat_kind 区分单聊主线（dm）与任务会话（task，task_id 子键）。
 *   - 删除联动：员工删除 → 级联清；单条删除（messageId 级）不涉及本表（本表行没有 DSH messageId）。
 */
export const DM_REPLY_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_dm_reply (
    id          TEXT    NOT NULL,                          -- UUID 主键（系统生成）
    employee_id TEXT    NOT NULL REFERENCES dasep_employee(id) ON DELETE CASCADE,  -- 归属员工 UUID
    chat_kind   TEXT    NOT NULL CHECK (chat_kind IN ('dm','task')),               -- 单聊主线 / 任务会话
    task_id     TEXT,                                      -- chat_kind='task' 时的任务子键（否则 NULL）
    intent      TEXT    NOT NULL,                          -- 命中的意图（greeting / createTeam / …）
    user_text   TEXT    NOT NULL,                          -- 真人原话
    reply_text  TEXT    NOT NULL,                          -- 本地应答正文（含后台任务报错，直接进管家气泡）
    created_at  INTEGER NOT NULL,                          -- 毫秒
    -- 2026-11-13：本地轮次升级为通用后台任务。默认值让历史行（问候类即时回执）天然是 done，
    -- 不需要数据迁移；新任务由 dm-jobs/runner 落 pending，DSH 后台跑完回写 done/failed。
    job_kind    TEXT    NOT NULL DEFAULT '',               -- 任务类型（team-draft / …）；空 = 无后台任务的即时回执
    job_status  TEXT    NOT NULL DEFAULT 'done',           -- pending / done / failed / consumed
    result_json TEXT,                                      -- 成功结果 JSON（前端据此恢复草案确认卡等结果 UI）
    error_detail TEXT,                                     -- 原始异常（只进日志/排查，绝不展示给用户）
    updated_at  INTEGER,                                   -- 最后一次状态变更（毫秒）
    PRIMARY KEY (id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_dasep_dm_reply ON dasep_dm_reply (employee_id, chat_kind, created_at);
`

/**
 * P1-2：长期记忆检索 FTS5 索引表（方案 A 检索权威的数据层）。
 *
 * contentless FTS5（未指定 content=）：只存分词索引 + UNINDEXED 元数据列，**不存正文副本**；
 * 检索时 JOIN 回源表拿原文（`dasep_session_message` / `dasep_chat_message`）——被删除的消息
 * （删除联动已清理源行）自然从结果消失，FTS 残留行无需物理清理（join 过滤兜底）。
 *
 * 索引维护 = 写入单点（方案 A 同款哲学）：`session-message-store.append` / `chat-store.send`
 * 成功后各插一行（见 db/longconv-fts.ts#indexMessageFts），失败 warn 不阻断（fail-open）。
 * 两源统一形状：message_id（源表 UUID）+ source（'session'|'chat'）+ content（分词正文）+
 * created_at。同 message_id 重复插入无 UNIQUE 约束 → 检索 SQL 以 DISTINCT message_id 收敛。
 *
 * 分词：默认 unicode61（对 CJK 逐字切分，中文短语召回需词级查询词拆分；向量升级路径见
 * P1-2 文档待确认项——表结构与检索接口不变，届时换 tokenizer 或加向量列即可）。
 */
export const RETRIEVAL_FTS_SCHEMA_SQL = `CREATE VIRTUAL TABLE IF NOT EXISTS dasep_longconv_fts USING fts5(
    message_id UNINDEXED,
    source     UNINDEXED,
    content,
    created_at UNINDEXED
);`

/**
 * P0-2：群聊历史摘要缓存表（投喂「滑动窗口原文 + 历史 LLM 摘要」的摘要持久缓存；
 * 实现层 db/team-digest-store.ts）。摘要非消息真源（真源 = dasep_chat_message），
 * 缓存失效只触发重建，不影响投喂主链路。FK 级联：团队删除即清摘要。
 */
export const TEAM_DIGEST_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_team_digest (
    team_id         TEXT    NOT NULL REFERENCES dasep_team(id) ON DELETE CASCADE,  -- 团队 UUID（PK）
    digest_until_id TEXT    NOT NULL,        -- 已纳入摘要的最新历史消息 id（窗口起点之前的最后一条历史；增量判定边界）
    summary         TEXT    NOT NULL,        -- 摘要文本（渲染时按 summary.maxChars 截断）
    updated_at      INTEGER NOT NULL,        -- 显式毫秒
    PRIMARY KEY (team_id)
) WITHOUT ROWID;
`

/**
 * S22 审计双记：员工动作留痕表（employeeId + 发起人 userId 双记，责任可追溯）。
 * - 不设 FK 级联：员工/团队删除后审计行**保留**（离职追溯/责任界定，对齐现有双通道审计）。
 * - detail_json 只记非敏感元信息（动作名/目标/结果码），不落消息正文与敏感值。
 * - created_at 显式毫秒（Date.now()）写入，保证 audit/list 降序稳定。
 */
export const AUDIT_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_audit (
    id           TEXT    NOT NULL,                          -- UUID 主键（系统生成）
    actor_kind   TEXT    NOT NULL CHECK (actor_kind IN ('employee','human')),  -- 动作主体：数字员工 / 真人
    employee_id  TEXT,                                      -- 员工 UUID（actor_kind=employee 必填；human 为 NULL；无级联，员工删除后保留）
    user_id      TEXT    NOT NULL,                          -- 发起真人 userId（未接真实身份时占位 user:local）
    team_id      TEXT,                                      -- 动作所属团队 UUID（可空）
    action       TEXT    NOT NULL,                          -- 动作名（chat/send、task/claim、meeting/vote、interrupt…）
    target       TEXT,                                      -- 目标对象描述（sessionId / 任务标题 / 会议标题，可空）
    detail_json  TEXT,                                      -- 非敏感元信息 JSON（结果码/参数键，不落正文与敏感值）
    task_id      TEXT,                                      -- O3：归属任务 UUID（任务轴按此列精确过滤；老行 NULL）
    created_at   INTEGER NOT NULL,                          -- 显式毫秒（Date.now()）
    PRIMARY KEY (id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_dasep_audit_employee ON dasep_audit (employee_id, created_at);
CREATE INDEX IF NOT EXISTS idx_dasep_audit_user     ON dasep_audit (user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_dasep_audit_team     ON dasep_audit (team_id, created_at);
`
// 注意：`idx_dasep_audit_task` 不能写进上面这条 DDL —— 老库执行这段 `CREATE INDEX` 时
// 还没有 task_id 列会直接报 `no such column`，把整个 ensure 打断。
// 该索引在 ensureDigitalEmployeeSchema 里「补列之后」创建（幂等 CREATE IF NOT EXISTS）。

// ---------------------------------------------------------------------------
// S25 IM 桥接映射表（外部平台用户/会话 ↔ dasep 员工/团队）
// 外部真人身份与外部会话绑定分开两张表：
//   - dasep_im_user：平台用户 → dasep 真人身份 user:<uuid>（首次消息自动注册；审计 userId 真源）；
//   - dasep_im_binding：外部会话键（微信 from_user_id / room_id；QQ openid / channel_id）
//     → dasep 目标（员工 UUID / 团队 UUID）。主键全 UUID；外键不设级联（外部绑定与
//     员工/团队删除解耦——绑定残留由路由层按目标不存在回落，审计保留）。
// ---------------------------------------------------------------------------
export const IM_USER_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_im_user (
    id              TEXT    NOT NULL,                          -- UUID 主键（系统生成）
    channel         TEXT    NOT NULL CHECK (channel IN ('wechat','qq')),  -- 外部平台
    platform_user_id TEXT   NOT NULL,                          -- 平台用户 id（微信 from_user_id / QQ openid）
    dasep_user_id   TEXT    NOT NULL,                          -- dasep 真人身份 user:<uuid>
    name            TEXT    NOT NULL,                          -- 显示名（平台昵称或占位）
    created_at      INTEGER NOT NULL,                          -- 显式毫秒
    PRIMARY KEY (id)
) WITHOUT ROWID;

CREATE UNIQUE INDEX IF NOT EXISTS idx_dasep_im_user_platform ON dasep_im_user (channel, platform_user_id);
`

export const IM_BINDING_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_im_binding (
    id           TEXT    NOT NULL,                             -- UUID 主键（系统生成）
    channel      TEXT    NOT NULL CHECK (channel IN ('wechat','qq')),
    external_key TEXT    NOT NULL,                             -- dm=对端用户 id；group=群标识
    chat_type    TEXT    NOT NULL CHECK (chat_type IN ('dm','group')),
    target_kind  TEXT    NOT NULL CHECK (target_kind IN ('employee','team')),
    target_id    TEXT    NOT NULL,                             -- 员工/团队 UUID
    user_id      TEXT,                                         -- 绑定创建人 dasep 用户 id（可空）
    created_at   INTEGER NOT NULL,                             -- 显式毫秒
    PRIMARY KEY (id)
) WITHOUT ROWID;

CREATE UNIQUE INDEX IF NOT EXISTS idx_dasep_im_binding_key ON dasep_im_binding (channel, external_key);
CREATE INDEX IF NOT EXISTS idx_dasep_im_binding_target ON dasep_im_binding (target_kind, target_id);
`

// 员工会话回复回发路由（S25d）：员工 chatSend 受理后由桥接登记「该 DSH 会话 → 外部回发目标」；
// host 回复捕获器（agent/assistant-stream）按 sessionId 查此表，回复完成后回发外部并保留
// （继续会话可复用）。会话关闭/员工删除时由桥接清理。
export const IM_REPLY_ROUTE_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_im_reply_route (
    id           TEXT    NOT NULL,                             -- UUID 主键
    session_id   TEXT    NOT NULL,                             -- DSH 会话 id（员工会话映射同源）
    channel      TEXT    NOT NULL CHECK (channel IN ('wechat','qq')),
    chat_type    TEXT    NOT NULL CHECK (chat_type IN ('dm','group')),
    external_key TEXT    NOT NULL,                             -- 回发目标：dm=对端用户 id；group=群标识
    created_at   INTEGER NOT NULL,
    PRIMARY KEY (id)
) WITHOUT ROWID;

CREATE UNIQUE INDEX IF NOT EXISTS idx_dasep_im_reply_route_session ON dasep_im_reply_route (session_id);
`

// 回复回发出站队列（S25d）：host 回复捕获器（agent/assistant-stream）拿到员工回复后按
// reply_route 写入本表（pending），dasep-im 模块后端轮询取 pending 并回发外部、标记 sent。
// 持久化 = 进程崩溃不丢（重启后 pending 继续发）。每行一次发送（sent 后不再重发）。
export const IM_OUTBOX_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_im_outbox (
    id           TEXT    NOT NULL,                             -- UUID 主键
    channel      TEXT    NOT NULL CHECK (channel IN ('wechat','qq')),
    chat_type    TEXT    NOT NULL CHECK (chat_type IN ('dm','group')),
    external_key TEXT    NOT NULL,                             -- 回发目标：dm=对端用户 id；group=群标识
    text         TEXT    NOT NULL,
    status       TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent')),
    created_at   INTEGER NOT NULL,
    sent_at      INTEGER,
    PRIMARY KEY (id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_dasep_im_outbox_pending ON dasep_im_outbox (status, created_at);
`

// 外部会话「最近一次投递目标」备忘（2026-11-02）：QQ 里 @过一次小丽之后，**下一条不 @ 也还是她**。
// 与 dasep_im_binding 的区别（别合并成一张表）：
//   - binding = 用户显式绑定，优先级最高（改投别的 = 去 IM 绑定页解绑/重绑）；
//   - last_target = 隐式记忆，优先级**低于**「本条消息里的 @名字」（@了别人立刻改投，不改记忆的语义）；
//   - 落库而不是只放内存：DSH 重启后「接着聊」仍然成立（用户的真实诉求就是「连不上」）。
export const IM_LAST_TARGET_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_im_last_target (
    channel      TEXT    NOT NULL CHECK (channel IN ('wechat','qq')),
    external_key TEXT    NOT NULL,                             -- dm=对端用户 id；group=群标识
    chat_type    TEXT    NOT NULL CHECK (chat_type IN ('dm','group')),
    target_kind  TEXT    NOT NULL CHECK (target_kind IN ('employee','team')),
    target_id    TEXT    NOT NULL,                             -- 员工/团队 UUID
    updated_at   INTEGER NOT NULL,                             -- 显式毫秒（最后一次投递时刻）
    PRIMARY KEY (channel, external_key)
) WITHOUT ROWID;
`

// Lead 意图表（S26b）：真人聊天室消息不含 @ → 投喂团队 Lead（kind='task-intent'）时登记
// （status='awaiting'，带 original_text）；host 捕获器收到该 Lead 会话回复后补 reply_text 并置
// status='pending'；employee 模块轮询处理（解析回复 @ → 落板指派 / 回发聊天室）后置 'done'。
export const LEAD_INTENT_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_lead_intent (
    id               TEXT    NOT NULL,                          -- UUID 主键
    session_id       TEXT    NOT NULL,                          -- Lead 员工会话（投喂 task-intent 的 DSH 会话）
    team_id          TEXT    NOT NULL,                          -- 来源团队（UUID 外键引用 dasep_team）
    lead_employee_id TEXT    NOT NULL,                          -- Lead 员工 UUID
    original_text    TEXT    NOT NULL,                          -- 真人原消息（落板任务/回发上下文）
    sender_name      TEXT    NOT NULL DEFAULT '真人',           -- 真人显示名
    source           TEXT    NOT NULL DEFAULT 'chat' CHECK (source IN ('chat','dm')),  -- chat=团队聊天室；dm=单聊 Lead
    reply_text       TEXT,                                      -- Lead 回复（host 捕获器补写）
    reassign_task_id TEXT,                                      -- 非空 = 改派意图：Lead @ 成员后把该任务直接改派（SLA 回收唤醒，2026-11-04）
    intent_kind      TEXT    NOT NULL DEFAULT 'task',           -- 2026-11-09 意图种类：task=派活/讨论判定；collect=任务收口汇总（禁止 @ 建任务）
    status           TEXT    NOT NULL DEFAULT 'awaiting' CHECK (status IN ('awaiting','pending','done','failed')),
    attempts         INTEGER NOT NULL DEFAULT 0,                 -- P3/U2：消费重试计数；≥3 → failed 终态（毒丸不再阻塞队列）
    created_at       INTEGER NOT NULL,
    replied_at       INTEGER,
    claimed_at       INTEGER,
    PRIMARY KEY (id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_dasep_lead_intent_status ON dasep_lead_intent (status, created_at);
`

/**
 * P3/M6：个人任务轻表（普通员工单聊派活，不走 dasep_task 的 DAG/CAS）。
 * 单 owner、无并发冲突，故无 revision；status 终态 completed/failed。
 */
export const PERSONAL_TASK_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_personal_task (
    id           TEXT    NOT NULL,                              -- UUID 主键
    employee_id  TEXT    NOT NULL,                              -- 承接员工 UUID（普通员工，非 Lead）
    title        TEXT    NOT NULL,                              -- 任务标题（单聊原文）
    description  TEXT,                                          -- 可选：任务说明/上下文
    status       TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','in_progress','completed','failed')),
    checkpoint   TEXT,                                          -- 最近进展（JSON，员工 task_report 同款语义）
    retry_count  INTEGER NOT NULL DEFAULT 0,
    last_error   TEXT,
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL,
    PRIMARY KEY (id)
);

CREATE INDEX IF NOT EXISTS idx_dasep_personal_task_employee ON dasep_personal_task (employee_id, status);
`

/**
 * 群聊 FIFO 待办队列（2026-11-03 Router）：员工正在执行时，群里 @ 它的新需求先入队
 * （不建任务、不抢跑）—— `session/prompt mode:'queue'` 追加进它正在跑的会话，
 * DSH 自身 FIFO 保证当前轮结束后按序接续；本表是可见性层（「X 名下排了 N 条」）。
 */
export const INBOX_QUEUE_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_employee_inbox_queue (
    id           TEXT    NOT NULL,                              -- UUID 主键
    team_id      TEXT    NOT NULL,                              -- 团队 UUID
    employee_id  TEXT    NOT NULL,                              -- 目标员工 UUID（被 @ 且正在忙）
    content      TEXT    NOT NULL,                              -- 原始消息正文（投喂时原样带上）
    sender_name  TEXT    NOT NULL DEFAULT '',                   -- 发送者显示名（快照）
    state        TEXT    NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','delivered')),
    created_at   INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    delivered_at INTEGER,                                       -- 投喂成功时刻（ms；NULL=未投）
    PRIMARY KEY (id)
);

CREATE INDEX IF NOT EXISTS idx_dasep_inbox_queue_target ON dasep_employee_inbox_queue (team_id, employee_id, state, created_at);
CREATE INDEX IF NOT EXISTS idx_dasep_inbox_queue_team ON dasep_employee_inbox_queue (team_id, created_at);
`

/**
 * 幂等建表（参照 skill-schema 三步语义，返回是否发生过**结构变更**）：
 * 1. dasep_employee 不存在 → 执行完整 DDL → true；
 * 2. 已存在但缺列（历史版本建的表）→ ALTER TABLE ADD COLUMN 幂等补列 → true；
 * 3. 已存在且结构完整 → 跳过 → false；
 *    （S6 起附加：dasep_employee_session 表缺失 → 独立补建 → true；
 *      S9 起附加：dasep_roster_name 表缺失 → 独立补建 → true）
 */
export async function ensureDigitalEmployeeSchema(db: IAppDb): Promise<boolean> {
    const rows = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='dasep_employee'",
    )
    if (rows.length === 0) {
        await db.exec(DIGITAL_EMPLOYEE_SCHEMA_SQL)
        await db.exec(EMPLOYEE_SESSION_SCHEMA_SQL)
        await db.exec(ROSTER_NAME_SCHEMA_SQL)
        await db.exec(MAILBOX_SCHEMA_SQL)
        await db.exec(TASK_SCHEMA_SQL)
        // 任务执行历史（2026-11-26）：首建即建（否则第二趟 ensure 才补建，幂等断言会失败）。
        await db.exec(TASK_ATTEMPT_SCHEMA_SQL)
        await db.exec(CHAT_MESSAGE_SCHEMA_SQL)
        await db.exec(SESSION_MESSAGE_SCHEMA_SQL)
        // 2026-11-12：单聊零模型本地应答记录表（首建即建，老库走函数末尾的同款补建）。
        await db.exec(DM_REPLY_SCHEMA_SQL)
        await db.exec(RETRIEVAL_FTS_SCHEMA_SQL)
        await db.exec(TEAM_DIGEST_SCHEMA_SQL)
        await db.exec(MEETING_SCHEMA_SQL)
        await db.exec(MEETING_TRANSCRIPT_SCHEMA_SQL)
        await db.exec(AUDIT_SCHEMA_SQL)
        await db.exec(IM_USER_SCHEMA_SQL)
        await db.exec(IM_BINDING_SCHEMA_SQL)
        await db.exec(IM_REPLY_ROUTE_SCHEMA_SQL)
        await db.exec(IM_OUTBOX_SCHEMA_SQL)
        await db.exec(IM_LAST_TARGET_SCHEMA_SQL)
        await db.exec(LEAD_INTENT_SCHEMA_SQL)
        await db.exec(EMPLOYEE_MARKET_SCHEMA_SQL)
        // P3/M6：个人任务轻表（首建即建——否则第二趟 ensure 才补建，幂等断言会失败）。
        await db.exec(PERSONAL_TASK_SCHEMA_SQL)
        // 群聊 FIFO 待办队列（2026-11-03，首建即建，同上）。
        await db.exec(INBOX_QUEUE_SCHEMA_SQL)
        // G1（2026-11-01）：常驻职责两表（首建即建，同上）。
        await db.exec(EMPLOYEE_ROUTINE_SCHEMA_SQL)
        // T1（2026-11-01）：工单调度五表（首建即建；老库走函数末尾的同款补建）。
        await ensureTicketSchema(db)
        return true
    }
    const cols = await db.query<{ name: string }>('PRAGMA table_info(dasep_employee)')
    const names = new Set(cols.map((c) => c.name))
    let changed = false
    // 未来加列在此追加 (列名, DDL) 对；历史版本缺列时幂等补列。
    // P1(S29)：kind / is_builtin / capability_tags 一次补齐（capability_tags P4 才消费，一次补列省一次 DDL）。
    const missing: ReadonlyArray<readonly [string, string]> = [
        ['kind', "TEXT NOT NULL DEFAULT 'worker'"],
        ['is_builtin', 'INTEGER NOT NULL DEFAULT 0'],
        ['capability_tags', "TEXT NOT NULL DEFAULT '[]'"],
        ['avatar', 'TEXT'],
        // 昵称（2026-10-30）：与 name 同行展示、聊天里可直接喊；历史库幂等补列。
        ['nickname', 'TEXT'],
        // 停用时刻（2026-10-31）：停用只禁言，不打断已在跑的那一轮；回复回写按此判断是否放行。
        ['disabled_at', 'INTEGER'],
        // 长期记忆开关（2026-11-01）：存量员工一律补 1（默认开）——「数字员工类默认开」，
        // 老员工升级后立即获得长期记忆，不需要人工逐个打开。
        ['long_term_memory', 'INTEGER NOT NULL DEFAULT 1'],
    ]
    for (const [col, ddl] of missing) {
        if (!names.has(col)) {
            // ⚠️ 列名必须显式拼进 DDL（ddl 只含类型/默认值）——此前只拼 ${ddl} 会在真缺列时
            // 生成 `ADD COLUMN TEXT NOT NULL DEFAULT ...` 脏列（历史坑：列名丢失）。
            await db.exec(`ALTER TABLE dasep_employee ADD COLUMN ${col} ${ddl}`)
            changed = true
        }
    }
    // S6：历史库升级补建员工会话映射表（独立幂等）。
    const sessionTables = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='dasep_employee_session'",
    )
    if (sessionTables.length === 0) {
        await db.exec(EMPLOYEE_SESSION_SCHEMA_SQL)
        changed = true
    } else {
        // S21：历史库补列 interrupted_at（叫停标记；NULL=未中断）——已有表缺列时幂等 ALTER。
        const sessionCols = await db.query<{ name: string }>('PRAGMA table_info(dasep_employee_session)')
        const sessionNames = new Set(sessionCols.map((c) => c.name))
        if (!sessionNames.has('interrupted_at')) {
            await db.exec('ALTER TABLE dasep_employee_session ADD COLUMN interrupted_at INTEGER')
            changed = true
        }
        // S37：历史库加 session_key 并扩主键 —— 只能重建表（SQLite 改不了 PRIMARY KEY）。
        // 详见 EMPLOYEE_SESSION_MIGRATE_V2_SQL 注释；整段幂等，残表自愈。
        if (!sessionNames.has('session_key')) {
            await db.exec(EMPLOYEE_SESSION_MIGRATE_V2_SQL)
            // V2 重建后的新表已自带 user_title / cwd（SCHEMA_SQL），刷新列快照避免下面重复 ALTER。
            // ⚠️ 漏了 cwd 会报 `duplicate column name: cwd` —— 老库（无 session_key）升级必踩。
            sessionNames.add('session_key')
            sessionNames.add('user_title')
            sessionNames.add('cwd')
            // P0-4：新 DDL 也带重构计数列，同样要登记，否则下面会报 duplicate column。
            sessionNames.add('turn_count')
            sessionNames.add('task_count')
            changed = true
        }
        // 会话标题隔离（2026-10-29）：历史库补列 user_title（员工会话标题只存 dasep.db，
        // host dasep-meta 的 setTitle/autoTitle 按员工映射分流到此列，main.db 不再落行）。
        // 幂等 ALTER：加列不动主键，无需重建表。新库由上面的 SCHEMA_SQL 直接带列。
        if (!sessionNames.has('user_title')) {
            await db.exec('ALTER TABLE dasep_employee_session ADD COLUMN user_title TEXT')
            changed = true
        }
        // 2026-10-29：历史库补列 cwd（建会话时实际 cwd）。有了它才能判定
        // 「团队工作空间改过了，但这条会话还留在旧目录」——否则「重开会话」只能靠人猜。
        // 存量行一律 NULL = 未知（不谎报漂移，见 employee-session-service 的漂移判定）。
        if (!sessionNames.has('cwd')) {
            await db.exec('ALTER TABLE dasep_employee_session ADD COLUMN cwd TEXT')
            changed = true
        }
        // P0-4（2026-10-31）：历史库补列「重构计数」——定期重构会话的触发依据。
        // 存量行一律 0（从当前时刻重新累计，不会因为历史会话老了就立刻触发重开）。
        if (!sessionNames.has('turn_count')) {
            await db.exec('ALTER TABLE dasep_employee_session ADD COLUMN turn_count INTEGER NOT NULL DEFAULT 0')
            changed = true
        }
        if (!sessionNames.has('task_count')) {
            await db.exec('ALTER TABLE dasep_employee_session ADD COLUMN task_count INTEGER NOT NULL DEFAULT 0')
            changed = true
        }
        // 2026-10-31：历史库补列「最近一次自动重构元信息」（JSON）。存量行 NULL = 从未自动重构。
        if (!sessionNames.has('rebuild_info')) {
            await db.exec('ALTER TABLE dasep_employee_session ADD COLUMN rebuild_info TEXT')
            changed = true
        }
    }
    // S9：历史库升级补建 roster 名字占用表（独立幂等）。
    const rosterTables = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='dasep_roster_name'",
    )
    if (rosterTables.length === 0) {
        await db.exec(ROSTER_NAME_SCHEMA_SQL)
        changed = true
    }
    // S11：历史库升级补建 mailbox 表（独立幂等）。
    const mailboxTables = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='dasep_mailbox'",
    )
    if (mailboxTables.length === 0) {
        await db.exec(MAILBOX_SCHEMA_SQL)
        changed = true
    } else {
        // P0-2：历史库补列（投递原子占位标记）；已有表缺列时幂等 ALTER。
        const mbCols = await db.query<{ name: string }>('PRAGMA table_info(dasep_mailbox)')
        if (!mbCols.some((c) => c.name === 'delivery_claimed_at')) {
            await db.exec('ALTER TABLE dasep_mailbox ADD COLUMN delivery_claimed_at INTEGER')
            changed = true
        }
        // P2-2：历史库补列（投递重试计数 + 死信标记）；已有表缺列时幂等 ALTER。
        if (!mbCols.some((c) => c.name === 'delivery_attempts')) {
            await db.exec('ALTER TABLE dasep_mailbox ADD COLUMN delivery_attempts INTEGER NOT NULL DEFAULT 0')
            await db.exec('ALTER TABLE dasep_mailbox ADD COLUMN dead_letter INTEGER NOT NULL DEFAULT 0')
            await db.exec('ALTER TABLE dasep_mailbox ADD COLUMN dead_letter_at INTEGER')
            changed = true
        }
        // T3：历史库补列（重试退避「下次可重投时间」）；已有表缺列时幂等 ALTER。
        if (!mbCols.some((c) => c.name === 'next_retry_at')) {
            await db.exec('ALTER TABLE dasep_mailbox ADD COLUMN next_retry_at INTEGER')
            changed = true
        }
    }
    // 群聊消息补「本批任务 id」（2026-10-31）：`task_assign` 的派发播报消息带上这次派出的任务，
    // 群聊窗口据此渲染「本次任务拆分」卡片（与单聊同一套模板）。老库幂等 ALTER，不动其他列。
    const chatMsgTables = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='dasep_chat_message'",
    )
    if (chatMsgTables.length > 0) {
        const chatCols = await db.query<{ name: string }>('PRAGMA table_info(dasep_chat_message)')
        if (!chatCols.some((c) => c.name === 'task_ids')) {
            await db.exec('ALTER TABLE dasep_chat_message ADD COLUMN task_ids TEXT')
            changed = true
        }
        // 群聊消息补「本轮模型请求摘要」（2026-11-08）：员工自然语言回复回写时随行落库，
        // 前端「复制元数据」据此带上 provider/model/token 用量/耗时。老库幂等 ALTER，存量 NULL。
        if (!chatCols.some((c) => c.name === 'model_json')) {
            await db.exec('ALTER TABLE dasep_chat_message ADD COLUMN model_json TEXT')
            changed = true
        }
    }
    // O3（2026-11-09）：审计补 task_id 列（任务轴按列精确过滤，不再靠 detailJson 全表扫 200 条）。
    // 老库 ADD COLUMN 幂等补列（存量行 NULL，查询侧用 detailJson LIKE 兜底），索引随后补齐。
    const auditTableForTask = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='dasep_audit'",
    )
    if (auditTableForTask.length > 0) {
        const auditCols = await db.query<{ name: string }>('PRAGMA table_info(dasep_audit)')
        if (!auditCols.some((c) => c.name === 'task_id')) {
            await db.exec('ALTER TABLE dasep_audit ADD COLUMN task_id TEXT')
            changed = true
        }
        await db.exec('CREATE INDEX IF NOT EXISTS idx_dasep_audit_task ON dasep_audit (task_id, created_at)')
    }
    // 2026-11-07 V3 迁移中断自愈：进程若在「RENAME 旧表 → 建新表 → 拷数据 → DROP 旧表」
    // 之间崩了，会留下 dasep_task_old_v3 残表。此时新表可能只是个空壳，数据以残表为准 ——
    // 丢掉半截新表，把残表改回原名，让下面的 V3 检测从头完整重跑一遍（绝不丢数据）。
    const staleV3 = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='dasep_task_old_v3'",
    )
    if (staleV3.length > 0) {
        await db.exec('DROP TABLE IF EXISTS dasep_task')
        await db.exec('ALTER TABLE dasep_task_old_v3 RENAME TO dasep_task')
        changed = true
    }
    // 终态分离 + 心跳列：查建表 DDL 里 CHECK 是否已含 'cancelled'。没有 → 重建表（幂等）。
    // 用 DDL 而不是「缺哪列」做判据：CHECK 放宽和加列必须一次性完成，分两次会各重建一回。
    const taskDdl = await db.query<{ sql: string }>(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='dasep_task'",
    )
    // 用 CHECK 的**完整枚举串**做判据，别只查 'cancelled' —— 新 DDL 的行内注释里
    // 也带这个词，判松了会让旧库被误判成「已迁移」而永远不重建。
    if (taskDdl.length > 0 && !taskDdl[0]!.sql.includes("'completed','cancelled','dead_letter'")) {
        await db.exec(TASK_MIGRATE_V3_SQL)
        changed = true
    }
    // S13：历史库升级补建共享任务板表（独立幂等）。
    const taskTables = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='dasep_task'",
    )
    if (taskTables.length === 0) {
        await db.exec(TASK_SCHEMA_SQL)
        changed = true
    } else {
        // S16：历史库补列（checkpoint / retry_count / last_error）——已有表缺列时幂等 ALTER。
        const taskCols = await db.query<{ name: string }>('PRAGMA table_info(dasep_task)')
        const taskNames = new Set(taskCols.map((c) => c.name))
        const taskMissing: ReadonlyArray<readonly [string, string]> = [
            ['checkpoint', 'TEXT'],
            ['retry_count', "INTEGER NOT NULL DEFAULT 0"],
            ['last_error', 'TEXT'],
            // 2026-10-29：幂等建任务（Lead 意图重试不再重复落板）。
            ['source_key', 'TEXT'],
            // 2026-10-29：叫停（status 仍落 completed，本列区分「叫停」与「完成」）。
            ['cancelled_at', 'INTEGER'],
            // S34 SLA 看门狗（助理）：心跳起点 + 最近评级（历史库幂等补列）。
            ['claimed_at', 'INTEGER'],
            ['sla_state', 'TEXT'],
            // S35 容错闭环：死信标记（历史库幂等补列）。
            ['dead_letter', 'INTEGER NOT NULL DEFAULT 0'],
            // F5（2026-10-31）：SLA 回收计数 + 冷却基准（原负责人短期内不得再认领同一任务）。
            ['reclaim_count', 'INTEGER NOT NULL DEFAULT 0'],
            ['last_reclaimed_at', 'INTEGER'],
            ['last_reclaim_owner_id', 'TEXT'],
            // 2026-11-01：交付验收（review_state 用列而不是第四种 status —— status 的 CHECK
            // 在旧库上放宽必须重建表，而验收态与「叫停」同构：都是对终态/执行态的一层标注）。
            ['review_state', 'TEXT'],
            ['submitted_at', 'INTEGER'],
            ['reviewed_at', 'INTEGER'],
            ['reviewed_by', 'TEXT'],
            ['review_note', 'TEXT'],
            // 2026-11-09：交付小结独立成列（此前只进 checkpoint，下一次 task_progress 就覆盖掉）。
            // 老库补列后为 NULL，仅影响「结案后回溯交付内容」，不改变任何读写路径的行为。
            ['result_summary', 'TEXT'],
            // 2026-11-09：待认领老化催办的节流基准（L5）。NULL = 从未催过。
            ['pending_nudge_at', 'INTEGER'],
            // 2026-11-01：派发确认（同款「用列不用第四种 status」的理由）。历史库补列后
            // 默认 NULL = 无需确认 —— 老任务保持旧行为，不会被翻成「待批准」。
            ['dispatch_state', 'TEXT'],
            // 2026-11-01：求助等待（员工卡住 → 任务挂起等答复，SLA 暂停）。
            // 同样用列而不是第四种 status：等待期间任务确实还是 in_progress（人还在岗），
            // 只是「现在不该催他」。老库补完默认 NULL = 不在等待，行为完全不变。
            ['ask_state', 'TEXT'],
            ['ask_question', 'TEXT'],
            ['asked_at', 'INTEGER'],
            ['asked_to', 'TEXT'],
            // 2026-11-04：任务↔会话隔离（来源会话绑定）。存量行 NULL = 旧任务（人工/旧版创建），
            // 在「按会话过滤」的列表里不出现 —— 严格隔离口径，不回流旧数据。
            ['origin_kind', 'TEXT'],
            ['origin_key', 'TEXT'],
            // 2026-11-22：转派/协办关系（存量行 NULL = 普通任务，不改变既有读写行为）。
            ['delegate_kind', 'TEXT'],
            ['parent_task_id', 'TEXT'],
            ['delegated_from_owner_id', 'TEXT'],
            // 2026-12-01 指派来源：决定「员工说接不了」时能不能拒接改派 ——
            // 真人指派的活必须执行（只有管家/数字员工派的才允许拒接重派）。
            // 存量行 NULL = 未知来源，按「不许拒接」处理（历史数据不动，口径从宽）。
            ['assign_source', 'TEXT'],
            // 2026-12-03 材料溯源：群聊 # 历史任务引用 id（JSON 数组）；存量行回填 '[]'。
            ['source_ref_task_ids', "TEXT NOT NULL DEFAULT '[]'"],
            // 2026-11-07：心跳拆分。正常路径由 V3 重建表一次带上；这里兜的是
            // 「DDL 已是新 CHECK 但列被手工删掉」这类畸形库。nullable 补列后立即回填。
            ['activity_at', 'INTEGER'],
            ['state_changed_at', 'INTEGER'],
        ]
        for (const [col, ddl] of taskMissing) {
            if (!taskNames.has(col)) {
                await db.exec(`ALTER TABLE dasep_task ADD COLUMN ${col} ${ddl}`)
                changed = true
            }
        }
        // 心跳列 nullable 补进来的存量行统一用 updated_at 回填（NULL 会让 SLA 把任务判成远古心跳）。
        await db.exec(
            'UPDATE dasep_task SET activity_at = COALESCE(activity_at, updated_at), state_changed_at = COALESCE(state_changed_at, updated_at) WHERE activity_at IS NULL OR state_changed_at IS NULL',
        )
        // 唯一索引必须**无条件再跑一次**：ALTER 补列不会带索引，老库补完列后没有它，
        // 幂等就只剩应用层的「先查后插」（并发下仍会放进来两条）。
        await db.exec(
            'CREATE UNIQUE INDEX IF NOT EXISTS uq_dasep_task_source ON dasep_task (team_id, source_key) WHERE source_key IS NOT NULL',
        )
        // 同款理由：待验收扫描索引也必须无条件补（ALTER 不带索引，老库补完列后没有它，
        // 超时自动通过与面板查询会退化成全表扫）。
        await db.exec(
            "CREATE INDEX IF NOT EXISTS idx_dasep_task_review ON dasep_task (submitted_at) WHERE review_state = 'submitted'",
        )
        // 同款理由：待派发扫描索引（派发确认开着时的面板查询 / 角标计数）。
        await db.exec(
            "CREATE INDEX IF NOT EXISTS idx_dasep_task_dispatch ON dasep_task (created_at) WHERE dispatch_state = 'proposed'",
        )
        // 同款理由：求助等待扫描索引（超时兜底 tick + 面板「等待答复」统计）。
        await db.exec(
            "CREATE INDEX IF NOT EXISTS idx_dasep_task_ask ON dasep_task (asked_at) WHERE ask_state = 'waiting'",
        )
        // 同款理由：SLA 心跳索引（V3 重建表后由迁移 SQL 建；老库补列路径在这里补）。
        await db.exec(
            'CREATE INDEX IF NOT EXISTS idx_dasep_task_activity ON dasep_task (status, activity_at)',
        )
    }
    // 2026-10-29：团队工作空间列（任务会话 cwd / 沙箱可写边界）——历史库幂等补列。
    const teamCols = await db.query<{ name: string }>('PRAGMA table_info(dasep_team)')
    if (teamCols.length > 0) {
        const teamNames = new Set(teamCols.map((c) => c.name))
        if (!teamNames.has('workspace_path')) {
            await db.exec('ALTER TABLE dasep_team ADD COLUMN workspace_path TEXT')
            changed = true
        }
        // 团队头像 id（创建团队时自选，存 dasep_team.avatar）——历史库幂等补列。
        if (!teamNames.has('avatar')) {
            await db.exec('ALTER TABLE dasep_team ADD COLUMN avatar TEXT')
            changed = true
        }
        // 群级提示词（2026-11-25）：群设定的正文与版本号。历史库走幂等补列；
        // 存量群一律 NULL/0（= 不注入），升级后行为与旧版完全一致，不会凭空多出一段规则。
        if (!teamNames.has('team_prompt')) {
            await db.exec('ALTER TABLE dasep_team ADD COLUMN team_prompt TEXT')
            changed = true
        }
        if (!teamNames.has('team_prompt_version')) {
            await db.exec('ALTER TABLE dasep_team ADD COLUMN team_prompt_version INTEGER NOT NULL DEFAULT 0')
            changed = true
        }
    }
    // S26f：历史库补列（lead_intent.source chat/dm）——已有表缺列时幂等 ALTER。
    const leadIntentTables = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='dasep_lead_intent'",
    )
    if (leadIntentTables.length === 0) {
        // ⚠️ 历史坑（2026-10-29 真机暴露）：S26 加表时只进了「首建」分支，老库（dasep_employee 已存在）
        // 永远走不到 → 表恒缺失 → 消费者每 2s 报 `no such table: dasep_lead_intent`（1700+ 条刷屏，
        // U2 的空 catch 一直吞掉了它）。此处补建，与其余独立表同款三步语义。
        await db.exec(LEAD_INTENT_SCHEMA_SQL)
        changed = true
    } else {
        const leadIntentCols = await db.query<{ name: string }>('PRAGMA table_info(dasep_lead_intent)')
        const leadIntentNames = new Set(leadIntentCols.map((c) => c.name))
        if (!leadIntentNames.has('source')) {
            await db.exec(`ALTER TABLE dasep_lead_intent ADD COLUMN source TEXT NOT NULL DEFAULT 'chat'`)
            changed = true
        }
        // P3/U2：历史库补列（lead_intent.attempts 消费重试计数）。SQLite 不支持 ALTER 改现有
        // 列的 CHECK 约束，故 failed 终态靠「takePending 排除 attempts≥3」兜底，旧库 CHECK 不必改。
        if (!leadIntentNames.has('attempts')) {
            await db.exec(`ALTER TABLE dasep_lead_intent ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0`)
            changed = true
        }
        // P1-5：历史库补列（取单原子占位标记）；已有表缺列时幂等 ALTER。
        if (!leadIntentNames.has('claimed_at')) {
            await db.exec(`ALTER TABLE dasep_lead_intent ADD COLUMN claimed_at INTEGER`)
            changed = true
        }
        // 2026-11-04：SLA 回收唤醒的「改派意图」——非空 = Lead @ 成员后把该任务直接改派（不新建）。
        if (!leadIntentNames.has('reassign_task_id')) {
            await db.exec(`ALTER TABLE dasep_lead_intent ADD COLUMN reassign_task_id TEXT`)
            changed = true
        }
        // 2026-11-09（L1）：意图种类 —— 收口意图（collect）与派活意图（task）走不同的消费分支，
        // 老库补列后默认 'task'，历史意图行为完全不变。
        if (!leadIntentNames.has('intent_kind')) {
            await db.exec(`ALTER TABLE dasep_lead_intent ADD COLUMN intent_kind TEXT NOT NULL DEFAULT 'task'`)
            changed = true
        }
    }
    // 任务执行历史（2026-11-26）：独立幂等 —— 与 dasep_task 是否新建无关，老库一律补建。
    const taskAttemptTables = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='dasep_task_attempt'",
    )
    if (taskAttemptTables.length === 0) {
        await db.exec(TASK_ATTEMPT_SCHEMA_SQL)
        changed = true
    }
    // P3/M6：历史库升级补建个人任务轻表（独立幂等，与 dasep_employee 升级同款三步）。
    const personalTaskTables = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='dasep_personal_task'",
    )
    if (personalTaskTables.length === 0) {
        await db.exec(PERSONAL_TASK_SCHEMA_SQL)
        changed = true
    }
    // 群聊 FIFO 待办队列（2026-11-03）：历史库升级补建（独立幂等，老库走不到首建分支必须单独补）。
    const inboxQueueTables = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='dasep_employee_inbox_queue'",
    )
    if (inboxQueueTables.length === 0) {
        await db.exec(INBOX_QUEUE_SCHEMA_SQL)
        changed = true
    }
    // S27：历史库补列（dasep_employee.market_template_id）——已有表缺列时幂等 ALTER。
    const empCols = await db.query<{ name: string }>('PRAGMA table_info(dasep_employee)')
    const empNames = new Set(empCols.map((c) => c.name))
    if (!empNames.has('market_template_id')) {
        await db.exec(`ALTER TABLE dasep_employee ADD COLUMN market_template_id TEXT`)
        changed = true
    }
    // S27：历史库升级补建数字员工市场表（独立幂等）。
    const marketTables = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='dasep_employee_market'",
    )
    if (marketTables.length === 0) {
        await db.exec(EMPLOYEE_MARKET_SCHEMA_SQL)
        changed = true
    } else {
        // P4(S32)：历史库补列（市场模板语义标签）——已有表缺列时幂等 ALTER。
        const marketCols = await db.query<{ name: string }>('PRAGMA table_info(dasep_employee_market)')
        if (!marketCols.some((c) => c.name === 'capability_tags')) {
            await db.exec(`ALTER TABLE dasep_employee_market ADD COLUMN capability_tags TEXT NOT NULL DEFAULT '[]'`)
            changed = true
        }
    }
    // S18：历史库升级补建团队聊天室消息表（独立幂等）。
    const chatTables = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='dasep_chat_message'",
    )
    if (chatTables.length === 0) {
        await db.exec(CHAT_MESSAGE_SCHEMA_SQL)
        changed = true
    }
    // P0-2：历史库升级补建群聊摘要缓存表（独立幂等；投喂链路与删除失效路径都要能命中，
    // 与 S18 同款「老库走不到首建分支必须独立补建」的坑）。
    const digestTables = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='dasep_team_digest'",
    )
    if (digestTables.length === 0) {
        await db.exec(TEAM_DIGEST_SCHEMA_SQL)
        changed = true
    }
    // P1-0：历史库升级补建会话维度消息镜像表（独立幂等；方案 A 双写点与 P1-1 检索数据源）。
    const sessionMsgTables = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='dasep_session_message'",
    )
    if (sessionMsgTables.length === 0) {
        await db.exec(SESSION_MESSAGE_SCHEMA_SQL)
        changed = true
    }
    // 2026-11-12：历史库升级补建单聊零模型本地应答表（独立幂等；不然老库（dasep_employee
    // 已存在 → 走不到首建分支）会永远缺表，问候类回执写库就报 `no such table`）。
    const dmReplyTables = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='dasep_dm_reply'",
    )
    if (dmReplyTables.length === 0) {
        await db.exec(DM_REPLY_SCHEMA_SQL)
        changed = true
    } else {
        // 2026-11-13：老库的 dasep_dm_reply 是 8 列（无任务状态）。逐列幂等补，缺哪列补哪列，
        // 都带 DEFAULT 让存量行自动视作「已完成的即时回执」，不影响已有问候类历史。
        const dmReplyCols = await db.query<{ name: string }>('PRAGMA table_info(dasep_dm_reply)')
        const dmReplyNames = new Set(dmReplyCols.map((c) => c.name))
        const dmReplyAdd: Array<[string, string]> = [
            ['job_kind', "TEXT NOT NULL DEFAULT ''"],
            ['job_status', "TEXT NOT NULL DEFAULT 'done'"],
            ['result_json', 'TEXT'],
            ['error_detail', 'TEXT'],
            ['updated_at', 'INTEGER'],
        ]
        for (const [col, ddl] of dmReplyAdd) {
            if (!dmReplyNames.has(col)) {
                await db.exec(`ALTER TABLE dasep_dm_reply ADD COLUMN ${col} ${ddl}`)
                changed = true
            }
        }
    }
    // P1-2：历史库升级补建检索 FTS5 虚拟表（独立幂等；虚拟表同样支持 IF NOT EXISTS，老库走
    // 不到首建分支必须独立补建，与 S18/P0-2/P1-0 同款坑）。
    const ftsTables = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='dasep_longconv_fts'",
    )
    if (ftsTables.length === 0) {
        await db.exec(RETRIEVAL_FTS_SCHEMA_SQL)
        changed = true
    }
    // S19：历史库升级补建会议室主表 + transcript 表（独立幂等）。
    const meetingTables = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='dasep_meeting'",
    )
    if (meetingTables.length === 0) {
        await db.exec(MEETING_SCHEMA_SQL)
        changed = true
    }
    const transcriptTables = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='dasep_meeting_transcript'",
    )
    if (transcriptTables.length === 0) {
        await db.exec(MEETING_TRANSCRIPT_SCHEMA_SQL)
        changed = true
    }
    // S22：历史库升级补建审计表（独立幂等；无历史列补建——新表即完整结构）。
    const auditTables = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='dasep_audit'",
    )
    if (auditTables.length === 0) {
        await db.exec(AUDIT_SCHEMA_SQL)
        changed = true
    }
    // S25：历史库升级补建 IM 桥接映射表（外部用户身份 + 会话绑定；新表即完整结构）。
    const imUserTables = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='dasep_im_user'",
    )
    if (imUserTables.length === 0) {
        await db.exec(IM_USER_SCHEMA_SQL)
        changed = true
    }
    const imBindingTables = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='dasep_im_binding'",
    )
    if (imBindingTables.length === 0) {
        await db.exec(IM_BINDING_SCHEMA_SQL)
        changed = true
    }
    // S25d：历史库升级补建回复回发路由表（员工会话 → 外部回发目标）。
    const imReplyRouteTables = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='dasep_im_reply_route'",
    )
    if (imReplyRouteTables.length === 0) {
        await db.exec(IM_REPLY_ROUTE_SCHEMA_SQL)
        changed = true
    }
    // S25d：历史库升级补建回复回发出站队列表。
    const imOutboxTables = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='dasep_im_outbox'",
    )
    if (imOutboxTables.length === 0) {
        await db.exec(IM_OUTBOX_SCHEMA_SQL)
        changed = true
    }
    // 2026-11-02：历史库升级补建「外部会话最近一次投递目标」备忘表（QQ 连聊要能记住上一位员工）。
    const imLastTargetTables = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='dasep_im_last_target'",
    )
    if (imLastTargetTables.length === 0) {
        await db.exec(IM_LAST_TARGET_SCHEMA_SQL)
        changed = true
    }
    // G1（2026-11-01）：历史库升级补建常驻职责表（独立幂等）。漏了这一段，老库
    // （dasep_employee 已存在 → 走不到首建分支）会永远缺表，巡检 tick 每 60s 报
    // `no such table` —— 与 S26 的 lead_intent 是同一个坑。
    const routineTables = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='dasep_employee_routine'",
    )
    if (routineTables.length === 0) {
        await db.exec(EMPLOYEE_ROUTINE_SCHEMA_SQL)
        changed = true
    }
    // P1-1：高频查询补索引（独立对象，老库重启即建；幂等）。原索引以 team_id/owner_id/mailbox 打头，
    // 对「status='in_progress'」「state='queued'」「按员工+会话维度」的查询都用不上 → 全表扫（每 60s 多次）。
    await db.exec('CREATE INDEX IF NOT EXISTS idx_dasep_task_status ON dasep_task (status, updated_at)')
    await db.exec('CREATE INDEX IF NOT EXISTS idx_dasep_mailbox_state ON dasep_mailbox (state, created_at)')
    await db.exec('CREATE INDEX IF NOT EXISTS idx_dasep_emp_session_key ON dasep_employee_session (employee_id, chat_kind, session_key, status)')
    // T1（2026-11-01）：工单调度五表 —— 老库（dasep_employee 已存在）走不到首建分支，必须在此独立补建，
    // 否则调度层一启动就 `no such table: dasep_ticket`（与 S26 lead_intent、G1 routine 同一个坑）。
    if (await ensureTicketSchema(db)) changed = true
    return changed
}
