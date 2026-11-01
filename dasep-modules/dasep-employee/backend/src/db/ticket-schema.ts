/**
 * 工单调度 schema（ticket-core 的持久化载体）—— 幂等建表。
 *
 * 库：**应用业务库** `~/.dasep/storage/dasep.db`（与 dasep_task / dasep_employee 同库）。
 *
 * ## 与 dasep_task 的关系：并行双跑，不迁移
 * `dasep_task` 是「团队任务板」（生命周期与进展混在 status 一个字段里），本组表是
 * 「事件工单」（Ticket / Assignment / Report 三层分离）。两者**并存**：
 * 老业务继续写 dasep_task，新调度层只写本组表，互不改写。等全量切流后再评估是否迁移历史。
 *
 * ## 为什么时间列是 TEXT 而非 INTEGER ms
 * 领域层（`domain/ticket-core/model.ts#isoTime`）明确要求时间戳规范成 ISO 字符串，
 * 以便**按字典序比较**（`input.at > report.at` 之类直接字符串比较）。若这里存 INTEGER ms，
 * 每个比较点都要改写成数值比较 —— 那就不是「吸附」而是「重写」了。
 * 所以本组表的时间列一律 `TEXT` 存 ISO（如 `2026-11-01T06:00:00.000Z`）。
 * 这与 DASEP 其余表的 INTEGER ms 惯例**有意不同**，勿「统一」。
 *
 * ## 实体与表的映射（8 个领域实体 → 5 张表）
 * | 领域实体 | 落法 |
 * |---|---|
 * | Thread | `dasep_ticket_thread`（订阅/评估/待评估队列都在行内 JSON） |
 * | Trigger | `dasep_ticket_trigger` |
 * | TriggerDisposition | 并入 trigger 行（`disposition` 列），1:1 且只按 id 查 |
 * | Ticket | `dasep_ticket`（Mandate / Attention / inputs / follows 内嵌 JSON） |
 * | Mandate | ticket 行内 JSON，**不可变**（无 UPDATE 路径） |
 * | Assignment | `dasep_ticket_assignment`（独立表：一次派工一行，可查历史与统计） |
 * | Report | 并入 assignment 行（`report` 列），1:1 |
 * | Decision | `dasep_ticket_decision` |
 *
 * Subscription **没有独立表**：`Thread.subscriptions`（哪些工单订了本话题）与
 * `Ticket.follows`（本工单跟了哪些话题）是同一关系的两个方向，各自留在所在行里。
 * 这样 `receive` 的 fan-out 只需读一行 thread，不必 JOIN。
 *
 * 另有第 6 张表 `dasep_ticket_ask`（问询队列）**不属于**上面这组映射：它是 Outbox 的
 * 本地持久化载体，装「工单还没建、先问人」的那一问 —— 领域层不需要它，人需要。
 *
 * 第 7 张表 `dasep_ticket_cursor`（来源位点）同理不属于领域映射：core 只定义
 * `SourceScope` 接口，位点归项目自己存（见该表 DDL 上方的说明）。
 */
import type { IAppDb } from '@dasep-ai/common'

/** 话题（Thread）：领域一致性边界，承载订阅关系与评估状态。 */
export const TICKET_THREAD_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_ticket_thread (
    thread_key     TEXT    NOT NULL,                            -- 'source:id'（领域主键，见 model.ts#threadKey）
    source         TEXT    NOT NULL,                            -- 来源系统：im / mes / webhook / dasep
    ref_id         TEXT    NOT NULL,                            -- 来源侧原生话题 id（群 id、告警话题键、单据号）
    created_at     TEXT    NOT NULL,                            -- ISO 字符串（字典序可比较，勿改 INTEGER）
    last_at        TEXT,                                        -- 本话题最新事件时刻（ISO）
    subscriptions  TEXT    NOT NULL DEFAULT '[]',               -- JSON：订了本话题的工单 id（fan-out 用）
    context_ids    TEXT    NOT NULL DEFAULT '[]',               -- JSON：只读跟读的工单 id（收到但不授权）
    correlated     TEXT    NOT NULL DEFAULT '[]',               -- JSON：与其共享过事件的话题 key（仅上下文）
    pending        TEXT    NOT NULL DEFAULT '[]',               -- JSON：待评估的 trigger id（去抖缓冲）
    evaluating     TEXT,                                        -- JSON：进行中的评估（每话题至多一个；NULL=空闲）
    expired        INTEGER NOT NULL DEFAULT 0,                  -- 连续过期次数（决策落定后清零）
    meta           TEXT    NOT NULL DEFAULT '{}',               -- JSON：来源原生属性（渠道/展示用）
    PRIMARY KEY (thread_key)
) WITHOUT ROWID;
`

/** 触发器（Trigger）：外部事件的标准形态，写入后不可变（disposition 列除外）。 */
export const TICKET_TRIGGER_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_ticket_trigger (
    id           TEXT    NOT NULL,                              -- 触发 id（来源侧幂等键；重复投递据此去重）
    source       TEXT    NOT NULL,
    threads      TEXT    NOT NULL,                              -- JSON：ThreadRef[]，[0] 为主话题（承载评估）
    actor        TEXT    NOT NULL,                              -- JSON：ActorRef（谁发出的）
    human        INTEGER NOT NULL DEFAULT 0,                    -- 1=人写的 / 0=系统、CI、bot
    addressed    TEXT,                                          -- mention / direct（人是否点名数字员工）
    at           TEXT    NOT NULL,                              -- ISO
    text         TEXT    NOT NULL DEFAULT '',                   -- 外部数据，按不可信文本处理
    channel      TEXT,                                          -- JSON：ChannelRef（回发地址；无则不回发）
    url          TEXT,
    meta         TEXT    NOT NULL DEFAULT '{}',                 -- JSON：来源原生细节，core 不解释
    disposition  TEXT,                                          -- JSON：TriggerDisposition（去向审计；1:1 内嵌）
    PRIMARY KEY (id)
) WITHOUT ROWID;
`

/** 工单（Ticket）：一等公民。Mandate 是不可变快照，工单转派/重试都不改写它。 */
export const TICKET_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_ticket (
    id           TEXT    NOT NULL,                              -- UUID 主键
    title        TEXT    NOT NULL,
    decision_id  TEXT    NOT NULL,                              -- 发起本工单的决策（审计链起点）
    mandate      TEXT    NOT NULL,                              -- JSON：不可变授权快照（strength/policyVersion/basis/actor/scope）
    channels     TEXT    NOT NULL DEFAULT '[]',                 -- JSON：来源渠道（答复按此回发）
    ended        TEXT,                                          -- JSON：{at,by,outcome,reason}；NULL=未结束
    attention    TEXT,                                          -- JSON：{id,question,triggerId}（等人工回答的问题）
    inputs       TEXT    NOT NULL DEFAULT '[]',                 -- JSON：TicketInput[]（外部输入 + 人工补记）
    undelivered  TEXT    NOT NULL DEFAULT '[]',                 -- JSON：尚未投递给在跑派工的 input id
    follows      TEXT    NOT NULL DEFAULT '[]',                 -- JSON：Follow[]（跟的话题；含验收话题）
    answers      TEXT    NOT NULL DEFAULT '[]',                 -- JSON：已答复的人工问题
    origin       TEXT    NOT NULL,                              -- JSON：{triggerId,triggerIds}（发起来源）
    execution    TEXT,                                          -- JSON：{name,directory,assignment}（执行侧选择）
    delivery     TEXT,                                          -- JSON：最近一次投递失败 {error,at}
    -- 执行员工（T4，2026-11-01）：工单由哪个数字员工干。领域模型（上游 Ticket）刻意
    -- 不含 worker —— 「谁执行」是 Executor 的决定，不进领域模型。所以单独一列，
    -- 由 Executor 读写：NULL = 未指定 → **不派工**（fail-closed，绝不随便挑人）。
    owner_employee_id TEXT,
    created_at   TEXT    NOT NULL,
    updated_at   TEXT    NOT NULL,
    revision     INTEGER NOT NULL DEFAULT 1,                    -- 乐观锁（DASEP 惯例；每次写 +1）
    PRIMARY KEY (id)
) WITHOUT ROWID;

-- 未结束工单（看门狗与「待人处理」列表的主查询路径）
CREATE INDEX IF NOT EXISTS idx_dasep_ticket_open ON dasep_ticket (updated_at) WHERE ended IS NULL;
`

/** 派工（Assignment）：一次派工一行；Report 内嵌（一派工一份报告，多次派工即多份）。 */
export const TICKET_ASSIGNMENT_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_ticket_assignment (
    id            TEXT    NOT NULL,                             -- UUID 主键
    ticket_id     TEXT    NOT NULL REFERENCES dasep_ticket(id) ON DELETE CASCADE,
    seq           INTEGER NOT NULL,                             -- 第几次派工（1 起，同一工单内递增）
    state         TEXT    NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','running','ended')),
    created_at    TEXT    NOT NULL,
    started_at    TEXT,
    ended_at      TEXT,
    ended_reason  TEXT,                                         -- retried / hostRestarted / stopped ...
    report        TEXT,                                         -- JSON：{state,summary,at}（progress/waiting/ready/blocked/failed/dropped）
    delivered_at  TEXT,                                         -- 输入最近一次抵达 worker 的时刻
    idle_at       TEXT,                                         -- worker 回合结束且无事可做的时刻
    PRIMARY KEY (id)
) WITHOUT ROWID;

CREATE UNIQUE INDEX IF NOT EXISTS uq_dasep_ticket_assignment_seq ON dasep_ticket_assignment (ticket_id, seq);
`

/** 决策（Decision）：每次评估的结论，含审计依据（命中的规则、证据）。 */
export const TICKET_DECISION_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_ticket_decision (
    id             TEXT   NOT NULL,
    eval_id        TEXT   NOT NULL,                             -- 所属评估（一次评估可产出多条）
    thread_key     TEXT   NOT NULL,                             -- 决策落在哪个话题
    trigger_ids    TEXT   NOT NULL DEFAULT '[]',                -- JSON：本批涉及的 trigger id
    policy_version TEXT   NOT NULL,                             -- 判定时的策略版本（事后可追溯）
    at             TEXT   NOT NULL,                             -- ISO
    kind           TEXT   NOT NULL CHECK (kind IN ('ignore','accept','reopen','stop','unavailable')),
    reason         TEXT   NOT NULL DEFAULT '[]',                -- JSON：Reason[]（code + values）
    strength       TEXT   NOT NULL CHECK (strength IN ('explicit','inferred')),
    ticket_id      TEXT,                                        -- accept 时产出的工单
    mandate        TEXT,                                        -- JSON：本决策产出的授权快照（与工单上那份一致）
    audit          TEXT,                                        -- JSON：评估方给的审计数据（规则评估/证据）
    dismissed      INTEGER NOT NULL DEFAULT 0,                  -- 1=人已忽略这条 unavailable 提示
    PRIMARY KEY (id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_dasep_ticket_decision_thread ON dasep_ticket_decision (thread_key, at);
`

/**
 * 问询队列（第 6 步 Outbox 的持久化载体）：**工单还没建**时问人「要不要做 / 该谁做」。
 *
 * 不属于上面 8 个领域实体的映射 —— 它是本地扩展：上游 `Attention` 是「工单已建、员工干活时
 * 问人」，而这一条恰恰是「不建单也要问」。领域层不需要它，**但人需要**：没有这张表，
 * 问询只活在 `Decision.audit` 里，人永远看不到、也答不了。
 *
 * ## 唯一性用「部分索引」表达
 * 一个话题同时只允许一条待答问询（`pending` / `delivered`）。新事件再来时旧的置
 * `superseded` —— 否则同一个群会被同一件事连问三天。`WHERE` 子句是部分唯一索引，
 * 只有 open 状态参与唯一性，历史记录可以无限条。
 *
 * ## 时间列同样是 TEXT ISO
 * 与其余工单表一致（`expires_at > now` 直接字典序比较即可）。
 */
export const TICKET_ASK_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_ticket_ask (
    id           TEXT    NOT NULL,                              -- UUID 主键
    thread_key   TEXT    NOT NULL,                              -- 问的是哪个话题（'source:id'）
    trigger_id   TEXT    NOT NULL,                              -- 触发本次问询的事件
    source       TEXT    NOT NULL,                              -- 来源系统（回信通道按它选）
    question     TEXT    NOT NULL,                              -- 展示给人的问题（人可读）
    candidates   TEXT    NOT NULL DEFAULT '[]',                 -- JSON：[{id,name,score}]（歧义时的可选项）
    status       TEXT    NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending','delivered','answered','expired','superseded')),
    answer       TEXT,                                          -- JSON：{kind,employeeId,employeeName,text,by,at}
    message_id   TEXT,                                          -- 投递出去的群聊消息 id（回执/撤回用）
    note         TEXT,                                          -- 投递说明（noChannel / deliverFailed:… / budgetExhausted）
    created_at   TEXT    NOT NULL,                              -- ISO
    expires_at   TEXT    NOT NULL,                              -- ISO：超过即 expired（sweep 收尸）
    answered_at  TEXT,
    PRIMARY KEY (id)
) WITHOUT ROWID;

CREATE UNIQUE INDEX IF NOT EXISTS uq_dasep_ticket_ask_open ON dasep_ticket_ask (thread_key) WHERE status IN ('pending','delivered');
CREATE INDEX IF NOT EXISTS idx_dasep_ticket_ask_status ON dasep_ticket_ask (status, created_at);
`

/**
 * 来源位点（第 7 步）：每个（来源, 话题）一条**水位**，只许前进。
 *
 * 不属于 8 个领域实体的映射 —— 上游 core 只定义 `SourceScope` 接口，位点归各项目自己存
 * （docs/002 明确「位点必须落在项目自己的库」）。没有这张表，进程重启后 webhook 会
 * 从「它能给的最早一条」重新灌一遍：`Trigger.id` 虽能去重，但**首次接上历史积压**会把
 * 几千条老告警全存下来并逐条评估（每条一次模型调用）。水位就是「从哪之后才算新事」。
 *
 * ## 为什么 `cursor` 是 TEXT 且能按字典序比较
 * 编码为 `<ISO 时间>#<12 位左补零序号>`（见 `domain/ticket-source.ts#cursorOf`）。
 * ISO 定宽、序号定宽 ⇒ **字典序 = 时间序**，SQL 里 `excluded.cursor > cursor` 直接成立，
 * 不必把位点拆成两列再写复合比较。序号的用处是同一毫秒内的多次推送仍能分先后。
 *
 * ## 为什么不放进 `dasep_ticket_thread`
 * 位点是**来源侧**的概念：一个话题可能同时被 webhook 与群聊喂（`Thread.correlated`），
 * 两者的水位互不相干；而且水位要比话题活得久（话题可以一直没有订阅）。
 */
export const TICKET_CURSOR_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dasep_ticket_cursor (
    source        TEXT    NOT NULL,                             -- 来源 key（webhook:mes / im / chat）
    scope         TEXT    NOT NULL,                             -- 位点作用域：本实现用话题 key（按设备/群分桶）
    cursor        TEXT    NOT NULL,                             -- '<ISO>#<12 位序号>'（字典序 = 时间序）
    last_event_id TEXT,                                         -- 最后一个被接受的事件 id（排障用）
    updated_at    TEXT    NOT NULL,                             -- ISO
    PRIMARY KEY (source, scope)
) WITHOUT ROWID;
`

/**
 * 硬断言 ①：Mandate 建单后不可变。
 *
 * 上游语义（`model.ts#Mandate`「Immutable authorization produced by an accept decision」）：
 * 授权是**接受那一刻**的快照，执行被它限住，它自身永不改变。要换授权只能新起一次接受。
 *
 * 为什么必须落在 DB 上，而不是「大家都守规矩」：
 * - 领域层的 `ticket.mandate` 是个普通字段，任何一次 `repo.tickets.save(ticket)` 都会整行 UPSERT；
 *   一个手滑的 `ticket.mandate = {...}` 就能把 inferred 改成 explicit，而且**没有任何地方会报错** ——
 *   表现是「某张本来只该观察的工单，突然有了执行权」。
 * - 应用层的 CAS 拦不住绕过仓储的直接 SQL（运维手改、未来的迁移脚本）。
 *
 * 所以三处一起收紧：① 本触发器让 UPDATE 直接 ABORT；② 仓储的 UPSERT 改成保留旧值
 * （`mandate = dasep_ticket.mandate`），否则正常保存也会撞触发器；③ 仓储在写入前比对指纹。
 *
 * `OLD.mandate IS NOT NEW.mandate` 用 `IS NOT` 而不是 `<>`：JSON 列理论上可以是 NULL，
 * 而 `NULL <> 'x'` 求值为 NULL（不触发），`IS NOT` 才把它算作「变了」。
 * 正常路径上两者相等（同一串 JSON 文本），触发器不介入。
 */
export const TICKET_MANDATE_GUARD_SQL = `CREATE TRIGGER IF NOT EXISTS trg_dasep_ticket_mandate_immutable
BEFORE UPDATE OF mandate ON dasep_ticket
WHEN OLD.mandate IS NOT NEW.mandate
BEGIN
    SELECT RAISE(ABORT, 'dasep: mandate is immutable (create a new assignment instead)');
END;
`

/** 本组表清单：(表名, DDL)，供 ensure 用「缺表即建」的统一循环。 */
export const TICKET_SCHEMA_TABLES: ReadonlyArray<readonly [string, string]> = [
    ['dasep_ticket', TICKET_SCHEMA_SQL],
    ['dasep_ticket_thread', TICKET_THREAD_SCHEMA_SQL],
    ['dasep_ticket_trigger', TICKET_TRIGGER_SCHEMA_SQL],
    ['dasep_ticket_assignment', TICKET_ASSIGNMENT_SCHEMA_SQL],
    ['dasep_ticket_decision', TICKET_DECISION_SCHEMA_SQL],
    ['dasep_ticket_ask', TICKET_ASK_SCHEMA_SQL],
    ['dasep_ticket_cursor', TICKET_CURSOR_SCHEMA_SQL],
]

/**
 * 幂等补建本组表（老库 / 首建库都能走到）。
 *
 * ⚠️ 历史坑（S26 lead_intent、G1 routine 各踩一次）：新表只进 `ensureDigitalEmployeeSchema`
 * 的首建分支 → 老库（`dasep_employee` 已存在）永远走不到 → 表恒缺失 → 消费者周期性报
 * `no such table`。所以这里按「逐表查 sqlite_master，缺就建」写，与调用点在哪个分支无关。
 *
 * @returns 是否真的建过表（用于 ensure 的 changed 汇总）
 */
export async function ensureTicketSchema(db: IAppDb): Promise<boolean> {
    let changed = false
    for (const [table, ddl] of TICKET_SCHEMA_TABLES) {
        const rows = await db.query<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type='table' AND name=?",
            [table],
        )
        if (rows.length === 0) {
            await db.exec(ddl)
            changed = true
        }
    }
    // 增量补列：`CREATE TABLE IF NOT EXISTS` 对已存在的表不会加列 —— 老库必须单独 ALTER，
    // 否则 `SELECT owner_employee_id` 直接 `no such column`（与「新表只挂首建分支」同一个坑的另一面）。
    const columns = await db.query<{ name: string }>('PRAGMA table_info(dasep_ticket)')
    const present = new Set(columns.map((column) => column.name))
    for (const [column, ddl] of TICKET_TICKET_LATE_COLUMNS) {
        if (present.has(column)) continue
        await db.exec(`ALTER TABLE dasep_ticket ADD COLUMN ${ddl}`)
        changed = true
    }
    // 守卫触发器每次都执行：`CREATE TRIGGER IF NOT EXISTS` 本身幂等，而它必须覆盖**老库**
    // （老库的表已存在、不会走上面的建表分支）。不计入 `changed` —— 触发器不变不代表 schema 变了，
    // 若计入，ensure 会永远返回 true，调用方的「是否迁移过」判断就失效了。
    await db.exec(TICKET_MANDATE_GUARD_SQL)
    return changed
}

/** `dasep_ticket` 建表后才加的列（列名 → DDL 片段）。补列时按序幂等执行。 */
const TICKET_TICKET_LATE_COLUMNS: ReadonlyArray<readonly [string, string]> = [
    ['owner_employee_id', 'owner_employee_id TEXT'],
]
