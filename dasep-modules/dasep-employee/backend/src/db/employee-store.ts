/**
 * 数字员工/团队 DAO —— `createEmployeeStore` / `createTeamStore`（复用 IAppDb/SqliteAppDb，
 * 不直接操作 node:sqlite）。
 *
 * 表：dasep_employee / dasep_employee_skill / dasep_employee_capability / dasep_team /
 * dasep_team_member（见 digital-employee-schema.ts，需先 ensureDigitalEmployeeSchema）。
 * 库：应用业务库 ~/.dasep/storage/dasep.db（getDbRoot()，与 dasep_skill 同库）。
 *
 * 引用硬拒（本层执行，判定纯函数来自 @dasep-ai/common/digital-employee）：
 *   - 员工 skill：引用的 skill 必须存在于 dasep_skill 且 enabled=1，否则抛错带缺失列表；
 *   - 团队 lead / 成员（employee 型）：引用员工必须存在（不存在 → 抛错带 id）。
 * 脏值归一：status / member_type 字面量非法 → 该行按默认处理（active / 直接判非法跳过），
 * 读路径不因脏数据整体失败（与 skill-store 口径一致）。
 */
import { missingSkillReferences, normalizeEmployeeStatus, quotaViolations, resolveTeamPrompt } from '../domain/index.ts'
import { type Employee, type EmployeeChatKind, type EmployeeDetail, type EmployeeInput, type EmployeeSession, type EmployeeSessionStatus, type EmployeeStatus, type IEmployeeSessionStore, type Team, type TeamDetail, type TeamInput, type TeamMember, type TeamMemberInput, type TeamMemberType } from '../domain/index.ts'
import { getDefaultLogger, logCatch, type IAppDb } from '@dasep-ai/common'
import { randomUUID } from 'node:crypto'
// P2-4：删会话映射/镜像时同步物理清 FTS 索引行。
import { deleteFtsBySessionIds } from './longconv-fts.ts'

const log = () => getDefaultLogger('dasep-employee.store')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/db/employee-store.ts' }

/**
 * 员工头像随机池（2026-11-14）：id 与前端 `employeeAvatars.tsx#AVATAR_CHOICES` 的稳定键
 * 对齐（a01–a36，目录只追加不改动）。创建员工未指定头像时随机取一个，避免全员同款默认
 * 人形（用户要求「员工创建的时候，头像要随机」）。渲染端对未知 id 有名字映射兜底，
 * 目录后续追加不影响这里。
 */
const EMPLOYEE_AVATAR_IDS: readonly string[] = Array.from({ length: 36 }, (_, i) => `a${String(i + 1).padStart(2, '0')}`)
function randomAvatarId(): string {
    return EMPLOYEE_AVATAR_IDS[Math.floor(Math.random() * EMPLOYEE_AVATAR_IDS.length)]!
}

// ---------------------------------------------------------------------------
// 行 → 领域对象（JSON 列反序列化 + 脏值归一）
// ---------------------------------------------------------------------------

interface RawEmployeeRow {
    id: string
    name: string
    nickname: string | null
    role: string | null
    persona: string | null
    model: string
    credential_scope: string | null
    sandbox_mode: string
    memory_scope: string | null
    context_mode: string
    long_term_memory: number | null
    status: string
    disabled_at: number | null
    market_template_id: string | null
    kind: string | null
    is_builtin: number | null
    capability_tags: string | null
    avatar: string | null
    created_at: number
    updated_at: number
}

/** P1(S29)：kind 脏值归一（只认 lead，其余回落 worker）。 */
function normalizeEmployeeKind(v: string | null): 'worker' | 'lead' {
    return v === 'lead' ? 'lead' : 'worker'
}

/** P1(S29)：capability_tags JSON 数组解析（脏值/非数组 → []，读路径不因脏数据失败）。 */
function parseCapabilityTags(raw: string | null): string[] {
    if (raw === null || raw === '') return []
    try {
        const parsed: unknown = JSON.parse(raw)
        if (!Array.isArray(parsed)) return []
        return parsed.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim())
    } catch (err) {
        logCatch(log(), { ...WHERE, fn: 'parseCapabilityTags' }, err)
        return []
    }
}

function toEmployee(r: RawEmployeeRow): Employee {
    return {
        id: r.id,
        name: r.name,
        nickname: r.nickname ?? null,
        role: r.role,
        persona: r.persona,
        model: r.model,
        credentialScope: r.credential_scope,
        sandboxMode: r.sandbox_mode,
        memoryScope: r.memory_scope,
        contextMode: r.context_mode,
        // 长期记忆：列缺失/为 NULL 视为开（历史库补列前的行也要按默认开处理）。
        longTermMemory: r.long_term_memory === null || r.long_term_memory === undefined ? true : r.long_term_memory === 1,
        status: normalizeEmployeeStatus(r.status),
        disabledAt: r.disabled_at === null || r.disabled_at === undefined ? null : Number(r.disabled_at),
        marketTemplateId: r.market_template_id,
        kind: normalizeEmployeeKind(r.kind),
        isBuiltin: r.is_builtin === 1,
        capabilityTags: parseCapabilityTags(r.capability_tags),
        avatar: r.avatar,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
    }
}

interface RawTeamRow {
    id: string
    name: string
    lead_employee_id: string | null
    routing_policy: string
    meeting_policy: string
    quota: string
    sandbox_mode: string | null
    credential_scope: string | null
    workspace_path: string | null
    avatar: string | null
    team_prompt: string | null
    team_prompt_version: number
    created_at: number
    updated_at: number
}

interface RawTeamMemberRow {
    team_id: string
    member_type: string
    employee_id: string | null
    user_id: string | null
    team_role: string | null
}

function parseJsonObject(raw: string, fallback: Record<string, unknown>): Record<string, unknown> {
    try {
        const parsed: unknown = JSON.parse(raw)
        return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : fallback
    } catch (err) {
        logCatch(log(), { ...WHERE, fn: 'parseJsonObject' }, err)
        return fallback
    }
}

function toTeam(r: RawTeamRow): Team {
    return {
        id: r.id,
        name: r.name,
        leadEmployeeId: r.lead_employee_id,
        routingPolicy: parseJsonObject(r.routing_policy, {}),
        meetingPolicy: parseJsonObject(r.meeting_policy, {}),
        quota: parseJsonObject(r.quota, {}),
        sandboxMode: r.sandbox_mode,
        credentialScope: r.credential_scope,
        workspacePath: r.workspace_path,
        avatar: r.avatar,
        // 群级提示词：NULL（存量群）与空串统一成 ''，调用方只需判一次空。
        teamPrompt: typeof r.team_prompt === 'string' ? r.team_prompt : '',
        teamPromptVersion: Number.isFinite(Number(r.team_prompt_version)) ? Number(r.team_prompt_version) : 0,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
    }
}

/** 成员行 → 领域对象；member_type 非法 → undefined（读路径跳过脏行）。 */
function toTeamMember(r: RawTeamMemberRow): TeamMember | undefined {
    if (r.member_type !== 'employee' && r.member_type !== 'human') return undefined
    return {
        teamId: r.team_id,
        memberType: r.member_type,
        employeeId: r.employee_id,
        userId: r.user_id,
        teamRole: r.team_role,
    }
}

// ---------------------------------------------------------------------------
// 员工 store
// ---------------------------------------------------------------------------

const EMPLOYEE_SELECT = 'SELECT * FROM dasep_employee'
const SKILLS_SELECT = 'SELECT skill_id FROM dasep_employee_skill WHERE employee_id = ? ORDER BY skill_id'
const CAPS_SELECT = 'SELECT tool_name FROM dasep_employee_capability WHERE employee_id = ? ORDER BY tool_name'

/** 批量读员工的 skill/能力白名单（一次查全部，避免 N+1；按 id/工具名排序，确定性输出）。 */
async function loadAttachments(db: IAppDb, ids: string[]): Promise<{ skills: Map<string, string[]>; caps: Map<string, string[]> }> {
    const skills = new Map<string, string[]>()
    const caps = new Map<string, string[]>()
    if (ids.length === 0) return { skills, caps }
    const placeholders = ids.map(() => '?').join(',')
    const skillRows = await db.query<{ employee_id: string; skill_id: string }>(
        `SELECT employee_id, skill_id FROM dasep_employee_skill WHERE employee_id IN (${placeholders}) ORDER BY skill_id`,
        ids,
    )
    const capRows = await db.query<{ employee_id: string; tool_name: string }>(
        `SELECT employee_id, tool_name FROM dasep_employee_capability WHERE employee_id IN (${placeholders}) ORDER BY tool_name`,
        ids,
    )
    for (const row of skillRows) {
        const list = skills.get(row.employee_id) ?? []
        list.push(row.skill_id)
        skills.set(row.employee_id, list)
    }
    for (const row of capRows) {
        const list = caps.get(row.employee_id) ?? []
        list.push(row.tool_name)
        caps.set(row.employee_id, list)
    }
    return { skills, caps }
}

/** 从 dasep_skill 取「已安装且启用」的 skill 名集合（引用硬拒判据）。
 *  skill 表未建（宿主尚未 ensureSkillSchema）→ 视为无已安装 skill（引用硬拒全拒），不抛错。 */
async function installedSkillNames(db: IAppDb): Promise<Set<string>> {
    const tables = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='dasep_skill'",
    )
    if (tables.length === 0) return new Set()
    const rows = await db.query<{ name: string }>("SELECT name FROM dasep_skill WHERE enabled = 1")
    return new Set(rows.map((r) => r.name))
}

/** 实体主键 UUID 校验（外键全经 UUID 关联；业务创建一律不传 id，由 DAO 生成）。 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** 员工模型引用格式：<provider>:<modelId>（对齐 DSH ModelSelection，装配时 session/selectModel）。
 *  ⚠️ modelId 自身可含冒号（如 ollama 的 `qwen3:14b` → 完整 ref `ollama:qwen3:14b`），
 *  所以只有**第一段**（provider）按严格字符集校验，其余（含冒号）都算 modelId；
 *  与装配侧 applyEmployeeModel 的「按第一个冒号切分」同口径。 */
const MODEL_REF_RE = /^[A-Za-z0-9_.-]+:[A-Za-z0-9_.:-]+$/

function assertValidEmployeeId(id: string): void {
    if (!UUID_RE.test(id)) {
        throw new Error(`[dasep-storage] 员工 id 非法（主键/外键必须为 UUID）: ${id}`)
    }
}

/** S9 名字永久不复用：占用表登记存在即拒（删除即占用，任何重建都不允许，含同 id）；
 *  未删除的主体 upsert 不触占用（占用表只由 remove 写入），同名自身更新自然允许。
 *  并发下由 PK(kind,name) 唯一约束兜底。
 *
 *  2026-12-08 残留占用容错：历史库里存在「旧主体删除 → 名字进占用表 → 又用同名建了在职主体」
 *  的脏数据（实测：占用记录 ecdea59a 已删，在职员工 cb039eb3 仍叫「前端开发工程师」，
 *  编辑保存被这条残留占用硬拒）。S9 的语义是「删除后不复用」，名字既已被在职主体复用，
 *  占用记录就已事实失效——此处放行，在职同名查重交给 assertEmployeeNamesAvailable /
 *  team 侧在职表保证，避免正常编辑被历史残留卡死。 */
async function assertNameClaimable(db: IAppDb, kind: 'employee' | 'team', name: string): Promise<void> {
    const claim = (await db.query<{ id: string }>('SELECT id FROM dasep_roster_name WHERE kind = ? AND name = ?', [kind, name]))[0]
    if (claim === undefined) return
    const liveTable = kind === 'employee' ? 'dasep_employee' : 'dasep_team'
    const reused = (await db.query<{ id: string }>(`SELECT id FROM ${liveTable} WHERE name = ? AND id <> ? LIMIT 1`, [name, claim.id]))[0]
    if (reused !== undefined) return // 名字已被别的在职主体复用 → 占用记录是残留，放行
    throw new Error(`[dasep-storage] 该名称「${name}」已被 ${kind === 'employee' ? '员工' : '团队'} 永久占用（删除后不复用），请更换名称`)
}

/** S9 删除后登记占用（INSERT OR IGNORE：首次登记生效，幂等）。 */
async function claimRosterName(db: IAppDb, kind: 'employee' | 'team', name: string, ownerId: string): Promise<void> {
    if (name === '') return
    await db.exec('INSERT OR IGNORE INTO dasep_roster_name (kind, name, id) VALUES (?, ?, ?)', [kind, name, ownerId])
}

/**
 * 名称 / 昵称查重（2026-11-08 用户口径「数字员工保存的时候，名称与昵称要查重」）。
 *
 * 群聊里名字和昵称都能直接喊人（见 domain/chat-router.ts#parseMentions 的句首裸称呼），
 * 所以它们实际是**同一个寻址命名空间**：A 的昵称撞 B 的名字、或两人昵称相同，都会让
 * 「叫小丽」不知道该唤醒谁。此前只有 name 走 `dasep_roster_name`（且只管删除后不复用），
 * 昵称完全不查、在职员工同名也不查 —— 保存时静默通过，运行时路由才出错。
 *
 * 校验口径：
 *   - 名称与昵称两两互查（name↔name / name↔nick / nick↔name / nick↔nick）；
 *   - 自己除外（编辑自身放行）；自己的 name === 自己的 nickname 允许（展示层已去重）；
 *   - 团队名、已删除名称的永久占用同样算冲突（员工/团队共用命名空间）；
 *   - 英文大小写不敏感，中文按 trim 后原样比较；
 *   - 禁用中的员工也算占用（随时可能重新启用，不能让名字漂移）。
 *
 * 放在 DAO 而不是某个 RPC：改名弹层、设置弹层、市场模板采纳、内置 Lead 装配
 * 全都走 employeeStore.upsert，单点校验才不会漏入口。
 */
function normEmployeeLabel(s: string): string {
    return s.trim().toLowerCase()
}

async function assertEmployeeNamesAvailable(
    db: IAppDb,
    id: string,
    name: string,
    nickname: string | null,
): Promise<void> {
    const candidates: { label: string; key: string; field: string }[] = [
        { label: name, key: normEmployeeLabel(name), field: '名称' },
    ]
    const nick = (nickname ?? '').trim()
    if (nick !== '' && normEmployeeLabel(nick) !== normEmployeeLabel(name)) {
        candidates.push({ label: nick, key: normEmployeeLabel(nick), field: '昵称' })
    }
    // 2026-12-08：取全量在职员工（含自己），既做查重（排除自己），又用于识别「残留占用」——
    // 名字当前被任何在职主体用着，说明占用表那条旧记录（删除→占名→又同名重建的历史脏数据）
    // 已事实失效，不该再把正常编辑判成冲突；真正的重复由 occupied 里的在职查重挡住。
    const [allEmployeeRows, teamRows, claimRows] = await Promise.all([
        db.query<{ id: string; name: string; nickname: string | null }>('SELECT id, name, nickname FROM dasep_employee'),
        db.query<{ name: string }>('SELECT name FROM dasep_team'),
        db.query<{ name: string; kind: string }>('SELECT name, kind FROM dasep_roster_name'),
    ])
    const liveNames = new Set<string>()
    for (const r of teamRows) liveNames.add(normEmployeeLabel(r.name))
    const occupied = new Map<string, string>()
    for (const r of allEmployeeRows) {
        const nk = normEmployeeLabel(r.name)
        const nickKey = normEmployeeLabel(r.nickname ?? '')
        liveNames.add(nk)
        if (nickKey !== '') liveNames.add(nickKey)
        if (r.id === id) continue // 自己不参与查重
        occupied.set(nk, `员工「${r.name}」的名称`)
        if (nickKey !== '') occupied.set(nickKey, `员工「${r.name}」的昵称`)
    }
    for (const r of teamRows) occupied.set(normEmployeeLabel(r.name), `团队「${r.name}」的名称`)
    for (const r of claimRows) {
        const key = normEmployeeLabel(r.name)
        if (liveNames.has(key)) continue // 名字有在职主体在用 → 这条占用是历史残留，跳过
        const label = r.kind === 'employee' ? '已删除员工的名称' : '已删除团队的名称'
        occupied.set(key, `${label}（永久占用）`)
    }
    for (const c of candidates) {
        const hit = occupied.get(c.key)
        if (hit !== undefined) {
            throw new Error(`[dasep-storage] ${c.field}「${c.label}」与${hit}重复，请更换（名称与昵称共用命名空间）`)
        }
    }
}

/** 创建员工 DAO（宿主/模块开库 + ensure 后调用一次，进程级单例）。 */
export function createEmployeeStore(db: IAppDb): import('../domain/index.ts').IEmployeeStore {
    async function readDetail(id: string): Promise<EmployeeDetail | undefined> {
        const rows = await db.query<RawEmployeeRow>(`${EMPLOYEE_SELECT} WHERE id = ?`, [id])
        if (rows.length === 0) return undefined
        return attach(rows[0])
    }

    async function attach(row: RawEmployeeRow): Promise<EmployeeDetail> {
        const base = toEmployee(row)
        const skillRows = await db.query<{ skill_id: string }>(SKILLS_SELECT, [row.id])
        const capRows = await db.query<{ tool_name: string }>(CAPS_SELECT, [row.id])
        return {
            ...base,
            skills: skillRows.map((r) => r.skill_id),
            capabilityAllowlist: capRows.map((r) => r.tool_name),
        }
    }

    return {
        async upsert(input: EmployeeInput): Promise<EmployeeDetail> {
            // 主键 UUID：业务创建不传 id → 系统生成（外键全经 UUID 关联）。
            const id = input.id ?? randomUUID()
            assertValidEmployeeId(id)
            const name = input.name.trim()
            if (name === '') throw new Error('[dasep-storage] 员工 name 不能为空')
            // S9 名字永久不复用：删除过的名字不得重建（未删除的同名自身更新自然放行）。
            await assertNameClaimable(db, 'employee', name)
            // 合并更新语义（仿 meta-store upsert）：patch 显式给才覆盖，未传保留旧值/默认。
            const prev = (await db.query<RawEmployeeRow>(`${EMPLOYEE_SELECT} WHERE id = ?`, [id]))[0]
            const role = input.role !== undefined ? input.role : (prev?.role ?? null)
            // 昵称：显式传（含 null=清空）覆盖；未传保留旧值；新员工默认 null。
            const nickname = input.nickname !== undefined ? (input.nickname ?? null) : (prev?.nickname ?? null)
            // 名称/昵称查重：必须在**合并后的最终值**上判（改名弹层只传 id+name，
            // 此时 nickname 来自 prev，也要一起参与冲突检查）。
            await assertEmployeeNamesAvailable(db, id, name, nickname)
            const persona = input.persona !== undefined ? input.persona : (prev?.persona ?? null)
            // model：显式传（含 ''=未设置）覆盖；未传保留旧值；新员工默认 ''=未设置（装配用「模型与智能」默认模型）
            const model = input.model !== undefined ? input.model : (prev?.model ?? '')
            const credentialScope = input.credentialScope !== undefined ? input.credentialScope : (prev?.credential_scope ?? null)
            // 权限档：显式传覆盖；未传保留旧值；**新员工默认最窄档 read-only**（2026-11-01 收紧）。
            // 旧默认 workspace-write 等于「没选权限就给了写」，与「三档只认创建时的设置」相反；
            // 装配侧（applySandboxMode）另有兜底：解析不出合法档也一律按 read-only 落。
            const sandboxMode = input.sandboxMode !== undefined ? input.sandboxMode : (prev?.sandbox_mode ?? 'read-only')
            const memoryScope = input.memoryScope !== undefined ? input.memoryScope : (prev?.memory_scope ?? null)
            const contextMode = input.contextMode !== undefined ? input.contextMode : (prev?.context_mode ?? 'fresh')
            // 长期记忆：显式传覆盖；未传保留旧值；新员工默认开（数字员工类默认开启）。
            // 历史库补列前的 prev 行 long_term_memory 为 null → 按开处理，与 toEmployee 同口径。
            const longTermMemory = input.longTermMemory !== undefined
                ? input.longTermMemory
                : (prev ? (prev.long_term_memory === null || prev.long_term_memory === undefined ? true : prev.long_term_memory === 1) : true)
            const status = input.status !== undefined ? normalizeEmployeeStatus(input.status) : (prev ? normalizeEmployeeStatus(prev.status) : 'active')
            // S27：采纳来源模板（显式传覆盖；未传保留旧值；新员工默认 null）
            const marketTemplateId = input.marketTemplateId !== undefined ? (input.marketTemplateId ?? null) : (prev?.market_template_id ?? null)
            // P1(S29)：kind / is_builtin / capability_tags（显式传覆盖；未传保留旧值；新员工默认 worker/false/[]）。
            // ⚠️ kind='lead' / is_builtin=true 仅由 ensureBuiltinLead（内置装配）写入；
            //   管理 RPC upsert 不透传这些字段（普通链路无法伪造内置员工）。
            const kind = input.kind !== undefined ? normalizeEmployeeKind(input.kind) : normalizeEmployeeKind(prev?.kind ?? null)
            const isBuiltin = input.isBuiltin !== undefined ? input.isBuiltin : (prev ? prev.is_builtin === 1 : false)
            const capabilityTags = input.capabilityTags !== undefined
                ? [...new Set(input.capabilityTags.map((t) => t.trim()).filter((t) => t !== ''))]
                : parseCapabilityTags(prev?.capability_tags ?? null)
            // 头像 id（显式传覆盖，含 null=清除；未传保留旧值）
            // 2026-11-14：**新建**且未传 → 随机取一个目录头像（用户要求创建时头像随机，
            // 避免新建员工全是同款默认人形）；编辑未传仍保留旧值，显式 null 仍是清除。
            const avatar = input.avatar !== undefined
                ? input.avatar
                : (prev?.avatar ?? (prev === undefined ? randomAvatarId() : null))
            // 关联表白名单替换：仅当显式传入 skills / capabilityAllowlist 时替换（未传 = 保留现有）
            const skillsProvided = input.skills !== undefined
            const capsProvided = input.capabilityAllowlist !== undefined
            const skills = skillsProvided ? [...new Set(input.skills ?? [])] : []
            const caps = capsProvided ? [...new Set(input.capabilityAllowlist ?? [])] : []
            // 引用硬拒：skill 必须已安装且启用（纯函数判定，DAO 落 IO）
            if (skillsProvided) {
                const missing = missingSkillReferences(skills, await installedSkillNames(db))
                if (missing.length > 0) {
                    throw new Error(`[dasep-storage] skill 引用未安装或未启用: ${missing.join(', ')}`)
                }
            }
            await db.transaction(async () => {
                await db.exec(
                    `INSERT INTO dasep_employee
                       (id, name, nickname, role, persona, model, credential_scope, sandbox_mode, memory_scope, context_mode, long_term_memory, status, market_template_id, kind, is_builtin, capability_tags, avatar)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                     ON CONFLICT(id) DO UPDATE SET
                       name=excluded.name, nickname=excluded.nickname, role=excluded.role, persona=excluded.persona,
                       model=excluded.model, credential_scope=excluded.credential_scope,
                       sandbox_mode=excluded.sandbox_mode, memory_scope=excluded.memory_scope,
                       context_mode=excluded.context_mode, long_term_memory=excluded.long_term_memory,
                       status=excluded.status,
                       -- 停用时刻（2026-10-31）：upsert 也能改 status，这里同步维护 disabled_at，
                       -- 否则「编辑员工顺手改成停用」会绕过停用时刻 → 那一轮的回复被当停用丢弃。
                       disabled_at=CASE WHEN excluded.status = 'disabled'
                                        THEN COALESCE(disabled_at, strftime('%s','now')*1000)
                                        ELSE NULL END,
                       market_template_id=excluded.market_template_id,
                       kind=excluded.kind, is_builtin=excluded.is_builtin, capability_tags=excluded.capability_tags,
                       avatar=excluded.avatar,
                       updated_at=strftime('%s','now')*1000`,
                    [id, name, nickname, role, persona, model, credentialScope, sandboxMode, memoryScope, contextMode, longTermMemory ? 1 : 0, status, marketTemplateId, kind, isBuiltin ? 1 : 0, JSON.stringify(capabilityTags), avatar],
                )
                if (skillsProvided) {
                    await db.exec('DELETE FROM dasep_employee_skill WHERE employee_id = ?', [id])
                    for (const skillId of skills) {
                        await db.exec('INSERT INTO dasep_employee_skill (employee_id, skill_id) VALUES (?, ?)', [id, skillId])
                    }
                }
                if (capsProvided) {
                    await db.exec('DELETE FROM dasep_employee_capability WHERE employee_id = ?', [id])
                    for (const tool of caps) {
                        await db.exec('INSERT INTO dasep_employee_capability (employee_id, tool_name) VALUES (?, ?)', [id, tool])
                    }
                }
            })
            const detail = await readDetail(id)
            if (detail === undefined) throw new Error(`[dasep-storage] 员工 upsert 后读取失败: ${id}`)
            return detail
        },

        async get(id: string): Promise<EmployeeDetail | undefined> {
            return readDetail(id)
        },

        async list(): Promise<EmployeeDetail[]> {
            const rows = await db.query<RawEmployeeRow>(`${EMPLOYEE_SELECT} ORDER BY name`)
            if (rows.length === 0) return []
            const { skills, caps } = await loadAttachments(db, rows.map((r) => r.id))
            return rows.map((r) => ({
                ...toEmployee(r),
                skills: skills.get(r.id) ?? [],
                capabilityAllowlist: caps.get(r.id) ?? [],
            }))
        },

        async remove(id: string): Promise<boolean> {
            // FK 级联（foreign_keys=ON）：skill/capability 关联行与 team_member 成员行自动删；
            // team.lead_employee_id 引用 ON DELETE SET NULL。
            // S9：删除后登记名字占用（永久不复用，防历史消息/会话错配）。
            const row = (await db.query<{ id: string; name: string }>('SELECT id, name FROM dasep_employee WHERE id = ?', [id]))[0]
            if (row === undefined) return false
            await db.transaction(async () => {
                // P2-4：删员工是物理删（DELETE）。FK 会级联删 dasep_employee_session 行，
                // 但 dasep_session_message 只按 session_id 挂、没有指向 employee_session 的 FK ——
                // 不在这里先反查并清掉，这些镜像行与它们的 FTS 索引行会变成永久孤儿（指向一个
                // 再也 JOIN 不到映射的会话）。先按 employee_session 反查 session_id，清 FTS，
                // 再清镜像，最后才删 employee（级联带走映射行本体）。
                const sessRows = await db.query<{ session_id: string }>(
                    'SELECT session_id FROM dasep_employee_session WHERE employee_id = ?',
                    [id],
                )
                const sessionIds = sessRows.map((r) => String(r.session_id))
                if (sessionIds.length > 0) {
                    await deleteFtsBySessionIds(db, sessionIds).catch((err: unknown) => {
                        log().warn('删员工清理会话 FTS 索引失败（不阻断删除）', { employeeId: id, error: String(err) })
                    })
                    const ph = sessionIds.map(() => '?').join(',')
                    await db.exec(
                        `DELETE FROM dasep_session_message WHERE session_id IN (${ph})`,
                        sessionIds,
                    ).catch((err: unknown) => {
                        log().warn('删员工清理会话镜像消息失败（不阻断删除）', { employeeId: id, error: String(err) })
                    })
                }
                await db.exec('DELETE FROM dasep_employee WHERE id = ?', [id])
                await claimRosterName(db, 'employee', row.name, id)
            })
            return true
        },

        async setStatus(id: string, status: EmployeeStatus): Promise<EmployeeDetail | undefined> {
            const normalized = normalizeEmployeeStatus(status)
            // 停用时刻只记「首次停用」：重复停用保留原值（否则宽限窗口会被无限刷新）；
            // 回启用清 NULL，下次停用重新记。
            await db.exec(
                `UPDATE dasep_employee
                    SET status = ?,
                        disabled_at = CASE WHEN ? = 'disabled' THEN COALESCE(disabled_at, ?) ELSE NULL END,
                        updated_at = strftime('%s','now')*1000
                  WHERE id = ?`,
                [normalized, normalized, Date.now(), id],
            )
            return readDetail(id)
        },

        async setModel(id: string, model: string): Promise<EmployeeDetail | undefined> {
            assertValidEmployeeId(id)
            // 空串 = 未设置（装配用默认）；非空须 `<provider>:<modelId>`（对齐 DSH ModelSelection）
            const value = typeof model === 'string' ? model.trim() : ''
            if (value !== '' && !MODEL_REF_RE.test(value)) {
                throw new Error(`[dasep-storage] 员工模型须为 <provider>:<modelId> 或空串（未设置）: ${value}`)
            }
            await db.exec(
                "UPDATE dasep_employee SET model = ?, updated_at = strftime('%s','now')*1000 WHERE id = ?",
                [value, id],
            )
            return readDetail(id)
        },
    }
}

// ---------------------------------------------------------------------------
// 团队 store
// ---------------------------------------------------------------------------

const TEAM_SELECT = 'SELECT * FROM dasep_team'
const MEMBERS_SELECT = 'SELECT * FROM dasep_team_member WHERE team_id = ?'

function assertValidTeamId(id: string): void {
    if (!UUID_RE.test(id)) {
        throw new Error(`[dasep-storage] 团队 id 非法（主键/外键必须为 UUID）: ${id}`)
    }
}

/** 创建团队 DAO（宿主/模块开库 + ensure 后调用一次，进程级单例）。 */
export function createTeamStore(db: IAppDb): import('../domain/index.ts').ITeamStore {
    async function readMembers(teamId: string): Promise<TeamMember[]> {
        const rows = await db.query<RawTeamMemberRow>(MEMBERS_SELECT, [teamId])
        const out: TeamMember[] = []
        for (const r of rows) {
            const member = toTeamMember(r)
            if (member !== undefined) out.push(member)
        }
        return out
    }

    async function readDetail(teamId: string): Promise<TeamDetail | undefined> {
        const rows = await db.query<RawTeamRow>(`${TEAM_SELECT} WHERE id = ?`, [teamId])
        if (rows.length === 0) return undefined
        return attach(rows[0])
    }

    async function attach(row: RawTeamRow): Promise<TeamDetail> {
        const base = toTeam(row)
        const members = await readMembers(row.id)
        let leadName: string | null = null
        if (row.lead_employee_id !== null) {
            const lead = await db.query<{ name: string }>('SELECT name FROM dasep_employee WHERE id = ?', [row.lead_employee_id])
            leadName = lead.length > 0 ? lead[0].name : null
        }
        return { ...base, members, leadName }
    }

    /** 成员引用校验：employee 型须存在；human 型须有 userId。抛错带引用 id。 */
    async function assertMemberRefs(members: TeamMemberInput[]): Promise<void> {
        for (const m of members) {
            if (m.memberType === 'employee') {
                const empId = m.employeeId ?? ''
                const rows = await db.query<{ id: string }>('SELECT id FROM dasep_employee WHERE id = ?', [empId])
                if (rows.length === 0) throw new Error(`[dasep-storage] 团队成员引用的员工不存在: ${empId}`)
            } else {
                if (typeof m.userId !== 'string' || m.userId === '') {
                    throw new Error('[dasep-storage] 真人成员必须提供 userId')
                }
            }
        }
    }

    return {
        async upsert(input: TeamInput): Promise<TeamDetail> {
            // 主键 UUID：业务创建不传 id → 系统生成（外键全经 UUID 关联）。
            const id = input.id ?? randomUUID()
            assertValidTeamId(id)
            const name = input.name.trim()
            // 群名称可空（2026-11-02）：不填落库保持空串，展示层用成员昵称拼名；空名不参与 S9 占名查重。
            if (name !== '') await assertNameClaimable(db, 'team', name)
            // lead 引用校验
            if (input.leadEmployeeId !== null && input.leadEmployeeId !== undefined) {
                const lead = await db.query<{ id: string }>('SELECT id FROM dasep_employee WHERE id = ?', [input.leadEmployeeId])
                if (lead.length === 0) throw new Error(`[dasep-storage] 团队 lead 引用的员工不存在: ${input.leadEmployeeId}`)
            }
            const members = input.members ?? []
            await assertMemberRefs(members)
            // S24 团队配额：合并更新后的 quota（input 显式给覆盖，未传保留旧值）+ 全量替换后的成员计数。
            const prevTeam = (await db.query<RawTeamRow>(`${TEAM_SELECT} WHERE id = ?`, [id]))[0]
            const quota = input.quota ?? (prevTeam ? parseJsonObject(prevTeam.quota, {}) : {})
            // 工作空间（2026-10-29）：合并语义 —— 显式传（含 ''/null = 清除）覆盖，未传保留旧值。
            const workspacePath = input.workspacePath !== undefined
                ? (typeof input.workspacePath === 'string' && input.workspacePath.trim() !== '' ? input.workspacePath.trim() : null)
                : (prevTeam?.workspace_path ?? null)
            // 团队头像 id（创建团队时自选）：显式传（含 ''/null = 清除）覆盖，未传保留旧值；新团队默认 null=按名字哈希群头像。
            const avatar = input.avatar !== undefined
                ? (typeof input.avatar === 'string' && input.avatar.trim() !== '' && input.avatar.trim().length <= 32 ? input.avatar.trim() : null)
                : (prevTeam?.avatar ?? null)
            // 群级提示词（2026-11-25）：与 workspacePath/avatar 同款合并语义，但规则收在
            // domain/team-prompt.ts 里（未传=保留、''=清除、内容真变才 +1 版本），
            // 因为「技能建团队」和「群设置保存」走的是两条不同的写库路径，语义必须同源。
            const promptResolution = resolveTeamPrompt(prevTeam?.team_prompt ?? null, input.teamPrompt)
            const teamPrompt = promptResolution.prompt
            const teamPromptVersion = (prevTeam?.team_prompt_version ?? 0) + (promptResolution.changed ? 1 : 0)
            if (members.length > 0) {
                const violations = quotaViolations(quota, {
                    members: members.length,
                    employees: members.filter((m) => m.memberType === 'employee').length,
                })
                if (violations.length > 0) {
                    throw new Error(`[dasep-storage] 团队配额超限: ${violations.join('; ')}`)
                }
            }
            await db.transaction(async () => {
                await db.exec(
                    `INSERT INTO dasep_team
                       (id, name, lead_employee_id, routing_policy, meeting_policy, quota, sandbox_mode, credential_scope, workspace_path, avatar, team_prompt, team_prompt_version)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                     ON CONFLICT(id) DO UPDATE SET
                       name=excluded.name, lead_employee_id=excluded.lead_employee_id,
                       routing_policy=excluded.routing_policy, meeting_policy=excluded.meeting_policy,
                       quota=excluded.quota, sandbox_mode=excluded.sandbox_mode,
                       credential_scope=excluded.credential_scope, workspace_path=excluded.workspace_path,
                       avatar=excluded.avatar, team_prompt=excluded.team_prompt,
                       team_prompt_version=excluded.team_prompt_version,
                       updated_at=strftime('%s','now')*1000`,
                    [
                        id,
                        name,
                        input.leadEmployeeId ?? null,
                        JSON.stringify(input.routingPolicy ?? {}),
                        JSON.stringify(input.meetingPolicy ?? {}),
                        JSON.stringify(input.quota ?? {}),
                        input.sandboxMode ?? null,
                        input.credentialScope ?? null,
                        workspacePath,
                        avatar,
                        teamPrompt,
                        teamPromptVersion,
                    ],
                )
                // members 显式传入才全量替换（白名单语义）；未传不清已有成员
                if (members.length > 0) {
                    await db.exec('DELETE FROM dasep_team_member WHERE team_id = ?', [id])
                    for (const m of members) {
                        await insertMember(db, id, m)
                    }
                }
            })
            const detail = await readDetail(id)
            if (detail === undefined) throw new Error(`[dasep-storage] 团队 upsert 后读取失败: ${id}`)
            return detail
        },

        async get(id: string): Promise<TeamDetail | undefined> {
            return readDetail(id)
        },

        async list(): Promise<TeamDetail[]> {
            const rows = await db.query<RawTeamRow>(`${TEAM_SELECT} ORDER BY name`)
            if (rows.length === 0) return []
            const memberRows = await db.query<RawTeamMemberRow>(
                `SELECT * FROM dasep_team_member WHERE team_id IN (${rows.map(() => '?').join(',')})`,
                rows.map((r) => r.id),
            )
            const byTeam = new Map<string, TeamMember[]>()
            for (const r of memberRows) {
                const member = toTeamMember(r)
                if (member === undefined) continue
                const list = byTeam.get(r.team_id) ?? []
                list.push(member)
                byTeam.set(r.team_id, list)
            }
            const leadIds = rows.map((r) => r.lead_employee_id).filter((x): x is string => x !== null)
            const leadNames = new Map<string, string>()
            if (leadIds.length > 0) {
                const leadRows = await db.query<{ id: string; name: string }>(
                    `SELECT id, name FROM dasep_employee WHERE id IN (${leadIds.map(() => '?').join(',')})`,
                    leadIds,
                )
                for (const r of leadRows) leadNames.set(r.id, r.name)
            }
            return rows.map((r) => ({
                ...toTeam(r),
                members: byTeam.get(r.id) ?? [],
                leadName: r.lead_employee_id !== null ? (leadNames.get(r.lead_employee_id) ?? null) : null,
            }))
        },

        async remove(id: string): Promise<boolean> {
            // S9：删除后登记名字占用（永久不复用）。
            const row = (await db.query<{ id: string; name: string }>('SELECT id, name FROM dasep_team WHERE id = ?', [id]))[0]
            if (row === undefined) return false
            await db.transaction(async () => {
                // P2-4：FK CASCADE 会清 dasep_chat_message / dasep_team_digest，但 FTS 虚拟表
                // 无 FK 不级联 —— 先按子查询把该群聊天室消息的 FTS 索引行物理删掉，否则留下
                // 永远 join 不到源行的幽灵 token（读侧 LEFT JOIN 虽兜底，索引体积只增不减）。
                await db.exec(
                    `DELETE FROM dasep_longconv_fts WHERE source = 'chat'
                     AND message_id IN (SELECT id FROM dasep_chat_message WHERE team_id = ?)`,
                    [id],
                ).catch((err: unknown) => {
                    log().warn('删群清理聊天室 FTS 索引失败（不阻断删群）', { teamId: id, error: String(err) })
                })
                await db.exec('DELETE FROM dasep_team WHERE id = ?', [id])
                await claimRosterName(db, 'team', row.name, id)
            })
            return true
        },

        async addMember(teamId: string, member: TeamMemberInput): Promise<TeamDetail> {
            await assertMemberRefs([member])
            const teamRow = (await db.query<RawTeamRow>(`${TEAM_SELECT} WHERE id = ?`, [teamId]))[0]
            if (teamRow === undefined) throw new Error(`[dasep-storage] 团队不存在: ${teamId}`)
            // S24 团队配额：addMember 前校验（成员总数 + 员工成员数），超限拒绝。
            const detailBefore = await readDetail(teamId)
            const usedMembers = (detailBefore?.members.length ?? 0) + 1
            const usedEmployees =
                (detailBefore?.members.filter((m) => m.memberType === 'employee').length ?? 0) + (member.memberType === 'employee' ? 1 : 0)
            const violations = quotaViolations(parseJsonObject(teamRow.quota, {}), { members: usedMembers, employees: usedEmployees })
            if (violations.length > 0) {
                throw new Error(`[dasep-storage] 团队配额超限: ${violations.join('; ')}`)
            }
            await insertMember(db, teamId, member)
            const detail = await readDetail(teamId)
            if (detail === undefined) throw new Error(`[dasep-storage] 团队读取失败: ${teamId}`)
            return detail
        },

        async removeMember(teamId: string, memberType: TeamMemberType, refId: string): Promise<TeamDetail> {
            await db.exec(
                memberType === 'employee'
                    ? 'DELETE FROM dasep_team_member WHERE team_id = ? AND member_type = ? AND employee_id = ?'
                    : 'DELETE FROM dasep_team_member WHERE team_id = ? AND member_type = ? AND user_id = ?',
                [teamId, memberType, refId],
            )
            const detail = await readDetail(teamId)
            if (detail === undefined) throw new Error(`[dasep-storage] 团队读取失败: ${teamId}`)
            return detail
        },
    }
}

/** 插入单个成员行（调用方已做引用校验；human 型 userId 由本函数最后把关）。 */
async function insertMember(db: IAppDb, teamId: string, m: TeamMemberInput): Promise<void> {
    if (m.memberType === 'employee') {
        await db.exec(
            'INSERT INTO dasep_team_member (team_id, member_type, employee_id, user_id, team_role) VALUES (?, ?, ?, NULL, ?)',
            [teamId, m.memberType, m.employeeId ?? '', m.teamRole ?? null],
        )
    } else {
        await db.exec(
            'INSERT INTO dasep_team_member (team_id, member_type, employee_id, user_id, team_role) VALUES (?, ?, NULL, ?, ?)',
            [teamId, m.memberType, m.userId ?? '', m.teamRole ?? null],
        )
    }
}

// ---------------------------------------------------------------------------
// 员工会话映射 DAO（S6 装配 / S8 冷恢复）—— dasep_employee_session
// ---------------------------------------------------------------------------

interface RawEmployeeSessionRow {
    employee_id: string
    session_id: string
    chat_kind: string
    session_key: string | null
    status: string
    interrupted_at: number | null
    cwd?: string | null
    created_at: number
    last_active_at: number
    user_title?: string | null
    turn_count?: number | null
    task_count?: number | null
    rebuild_info?: string | null
}

/** 会话维度/状态脏值归一（字面量非法 → 回落默认，读路径不因脏数据整体失败）。 */
function normalizeChatKind(v: string): EmployeeChatKind {
    return v === 'test' || v === 'team' || v === 'task' ? v : 'chat'
}
function normalizeSessionStatus(v: string): EmployeeSessionStatus {
    return v === 'closed' ? 'closed' : 'active'
}

function toEmployeeSession(r: RawEmployeeSessionRow): EmployeeSession {
    return {
        employeeId: r.employee_id,
        sessionId: r.session_id,
        chatKind: normalizeChatKind(r.chat_kind),
        sessionKey: r.session_key ?? '',
        status: normalizeSessionStatus(r.status),
        interruptedAt: r.interrupted_at === null || r.interrupted_at === undefined ? null : Number(r.interrupted_at),
        cwd: r.cwd === null || r.cwd === undefined ? null : String(r.cwd),
        createdAt: r.created_at,
        lastActiveAt: r.last_active_at,
        userTitle: r.user_title ?? null,
        turnCount: r.turn_count === null || r.turn_count === undefined ? 0 : Number(r.turn_count),
        taskCount: r.task_count === null || r.task_count === undefined ? 0 : Number(r.task_count),
        rebuildInfo: r.rebuild_info ?? null,
    }
}

/**
 * 员工会话映射 DAO 工厂（表 dasep_employee_session，需先 ensureDigitalEmployeeSchema）。
 *
 * 幂等语义（可继续子代理的核心）：
 *   - `getActive(employeeId, kind)`：同维度 active 会话存在 → 原样返回（复用同一 DSH session）；
 *   - `record(...)`：把 sessionId 记为「该维度当前会话」——无行则插入；有行则**覆盖**
 *     （session_id 替换 + status 置 active）。「不静默换会话」的防御在服务层：
 *     openChat 先查 active（存在则根本不会 record），record 只会落到空槽或 closed 槽
 *     （close = 显式释放槽位 → 允许换新会话）。
 *     2026-10-29 起它也是「重开会话」的落库入口（`sessionRestart`）：重开必须由人/Lead
 *     显式触发，走的是同一条 UPSERT，只是调用方跳过了 openChat 的复用判断。
 */
export function createEmployeeSessionStore(db: IAppDb): IEmployeeSessionStore {
    return {
        async getActive(employeeId, chatKind = 'chat', sessionKey = ''): Promise<EmployeeSession | undefined> {
            const rows = await db.query<RawEmployeeSessionRow>(
                'SELECT * FROM dasep_employee_session WHERE employee_id = ? AND chat_kind = ? AND session_key = ? AND status = ?',
                [employeeId, chatKind, sessionKey, 'active'],
            )
            return rows[0] === undefined ? undefined : toEmployeeSession(rows[0])
        },

        async record(employeeId, sessionId, chatKind = 'chat', sessionKey = '', cwd, rebuildInfo): Promise<EmployeeSession> {
            if (sessionId === '' || !/^[\w-]{1,64}$/.test(sessionId)) {
                throw new Error(`[dasep-storage] 会话 id 非法（须为 DSH 会话全键，1-64 位字母数字/下划线/连字符）: ${sessionId}`)
            }
            // cwd 三态（2026-10-29）：
            //   undefined → **不动**该列（兼容既有调用；不把已知的旧 cwd 抹成未知）
            //   null      → 显式置空（新会话确实回落到了 DSH 进程 cwd）
            //   string    → 写入（建会话时解析出的团队工作空间）
            // interrupted_at 一律清空：能走到 ON CONFLICT 的槽位只可能是「closed 槽重开」或
            // 「显式重开会话」，继承旧叫停标记会让新会话一开就拒收消息。
            // created_at 一并刷新——该列语义是「这条会话建立时间」，重开就是新会话的时间。
            const keepCwd = cwd === undefined
            // rebuild_info 一律**覆盖写**（含显式 null）：普通新建 / 手动「新开会话」要把上一轮的
            // 重构标记清掉，否则新会话会一直被当成「刚自动重构过」而弹提示。
            await db.exec(
                `INSERT INTO dasep_employee_session (employee_id, session_id, chat_kind, session_key, cwd, rebuild_info)
                 VALUES (?, ?, ?, ?, ?, ?)
                 ON CONFLICT(employee_id, chat_kind, session_key) DO UPDATE SET
                   session_id = excluded.session_id,
                   status = 'active',
                   interrupted_at = NULL,
                   rebuild_info = excluded.rebuild_info,
                   ${keepCwd ? '' : 'cwd = excluded.cwd,'}
                   created_at = strftime('%s','now')*1000,
                   last_active_at = strftime('%s','now')*1000`,
                [employeeId, sessionId, chatKind, sessionKey, cwd === undefined ? null : cwd, rebuildInfo ?? null],
            )
            const rows = await db.query<RawEmployeeSessionRow>(
                'SELECT * FROM dasep_employee_session WHERE employee_id = ? AND chat_kind = ? AND session_key = ?',
                [employeeId, chatKind, sessionKey],
            )
            const row = rows[0]
            if (row === undefined) throw new Error(`[dasep-storage] 员工会话映射写入后读取失败: ${employeeId}/${chatKind}/${sessionKey}`)
            return toEmployeeSession(row)
        },

        async close(employeeId, chatKind, sessionKey = ''): Promise<EmployeeSession | undefined> {
            await db.exec(
                "UPDATE dasep_employee_session SET status='closed', last_active_at = strftime('%s','now')*1000 WHERE employee_id = ? AND chat_kind = ? AND session_key = ?",
                [employeeId, chatKind, sessionKey],
            )
            const rows = await db.query<RawEmployeeSessionRow>(
                'SELECT * FROM dasep_employee_session WHERE employee_id = ? AND chat_kind = ? AND session_key = ?',
                [employeeId, chatKind, sessionKey],
            )
            return rows[0] === undefined ? undefined : toEmployeeSession(rows[0])
        },

        /** S21 叫停/恢复：写 interrupted_at（null=恢复）。会话不存在或已 closed → 拒绝。 */
        async setInterrupted(employeeId, chatKind, interruptedAt, sessionKey = ''): Promise<EmployeeSession | undefined> {
            const rows = await db.query<RawEmployeeSessionRow>(
                'SELECT * FROM dasep_employee_session WHERE employee_id = ? AND chat_kind = ? AND session_key = ?',
                [employeeId, chatKind, sessionKey],
            )
            if (rows[0] === undefined) throw new Error(`[dasep-storage] 员工会话不存在（无法叫停/恢复）: ${employeeId}/${chatKind}`)
            if (rows[0].status === 'closed') throw new Error(`[dasep-storage] 员工会话已关闭（无法叫停/恢复）: ${employeeId}/${chatKind}`)
            if (interruptedAt === null) {
                await db.exec(
                    "UPDATE dasep_employee_session SET interrupted_at = NULL, last_active_at = strftime('%s','now')*1000 WHERE employee_id = ? AND chat_kind = ? AND session_key = ?",
                    [employeeId, chatKind, sessionKey],
                )
            } else {
                await db.exec(
                    'UPDATE dasep_employee_session SET interrupted_at = ?, last_active_at = strftime(\'%s\',\'now\')*1000 WHERE employee_id = ? AND chat_kind = ? AND session_key = ?',
                    [interruptedAt, employeeId, chatKind, sessionKey],
                )
            }
            const after = await db.query<RawEmployeeSessionRow>(
                'SELECT * FROM dasep_employee_session WHERE employee_id = ? AND chat_kind = ? AND session_key = ?',
                [employeeId, chatKind, sessionKey],
            )
            return after[0] === undefined ? undefined : toEmployeeSession(after[0])
        },

        async listByEmployee(employeeId, chatKind?): Promise<EmployeeSession[]> {
            // 传维度时按维度过滤；不传 = 全部（含 task 子键会话，选择器据此区分主线/任务会话）。
            const rows = chatKind === undefined
                ? await db.query<RawEmployeeSessionRow>(
                    'SELECT * FROM dasep_employee_session WHERE employee_id = ? ORDER BY last_active_at DESC',
                    [employeeId],
                )
                : await db.query<RawEmployeeSessionRow>(
                    'SELECT * FROM dasep_employee_session WHERE employee_id = ? AND chat_kind = ? ORDER BY last_active_at DESC',
                    [employeeId, chatKind],
                )
            return rows.map(toEmployeeSession)
        },

        async getBySession(sessionId): Promise<EmployeeSession | undefined> {
            const rows = await db.query<RawEmployeeSessionRow>(
                'SELECT * FROM dasep_employee_session WHERE session_id = ?',
                [sessionId],
            )
            return rows[0] === undefined ? undefined : toEmployeeSession(rows[0])
        },

        /** 隔离用：本库 dasep_employee_session 全部去重 DSH 会话 id（不限状态/维度）。
         *  「新建任务」侧栏 / 工作空间浮层据此过滤数字员工会话。 */
        async listAllSessionIds(): Promise<string[]> {
            const rows = await db.query<{ session_id: string }>(
                'SELECT DISTINCT session_id FROM dasep_employee_session',
            )
            return rows.map((r) => r.session_id)
        },

        /** 侧栏活动标志用：active 单聊 / 群聊绑定（任务会话不进侧栏，排除 task）。 */
        async listActiveChatSessions(): Promise<{
            employeeId: string
            chatKind: EmployeeChatKind
            sessionKey: string
            sessionId: string
            lastActiveAt: number
        }[]> {
            const rows = await db.query<RawEmployeeSessionRow>(
                // 2026-11-09（B12）：把 'task' 一并纳入。此前这里只取 chat/team/test，而
                // teamChatChain 的「任务会话」来源与 teamChatDelete 的「删消息连带清任务会话」
                // 都靠本方法拿候选 —— kind 被过滤掉，两处逻辑等于永远空跑（删了群消息，
                // 员工在任务会话里照样记得；链路 tab 也缺了任务来源）。
                // 面向 UI 的 employee/chatSessions 在 RPC 层自行滤掉 task，展示口径不变。
                "SELECT * FROM dasep_employee_session WHERE status = 'active' AND chat_kind IN ('chat','team','test','task') ORDER BY last_active_at DESC",
            )
            return rows.map((r) => ({
                employeeId: r.employee_id,
                chatKind: r.chat_kind as EmployeeChatKind,
                sessionKey: r.session_key ?? '',
                sessionId: r.session_id,
                lastActiveAt: Number(r.last_active_at),
            }))
        },

        /** 群聊删除后清映射（2026-11-02）：DSH 会话已由宿主桥删掉，这里只删「本团队维度」的行。
         *  where 里带 team 维度是安全边界 —— 传一批别处的 sessionId 也不会被删。
         *  2026-11-09（B9）：任务会话（chatKind='task'，sessionKey=taskId）也算本团队维度，
         *  但只在该 taskId 确实属于本团队时才删（子查询回 dasep_task 校验），防止跨团队误删。 */
        async removeTeamSessions(teamId: string, sessionIds: string[]): Promise<number> {
            if (sessionIds.length === 0) return 0
            const ph = sessionIds.map(() => '?').join(',')
            const params = [...sessionIds, teamId, teamId]
            const where = `WHERE session_id IN (${ph})
                AND ((chat_kind = 'team' AND session_key = ?)
                 OR (chat_kind = 'task' AND session_key IN (SELECT id FROM dasep_task WHERE team_id = ?)))`
            const rows = await db.query<{ c: number }>(`SELECT COUNT(*) AS c FROM dasep_employee_session ${where}`, params)
            const n = Number(rows[0]?.c ?? 0)
            if (n === 0) return 0
            // P2-4：删镜像前先反查这批会话的消息 id 并物理清 FTS（失败 warn 不阻断映射删除）。
            await deleteFtsBySessionIds(db, sessionIds).catch((err: unknown) => {
                log().warn('removeTeamSessions 清理 FTS 索引失败（不影响映射删除）', { teamId, error: String(err) })
            })
            await db.exec(`DELETE FROM dasep_employee_session ${where}`, params)
            // P1-0 删改联动（方案 A）：映射摘除 → 清该批会话的镜像消息（dasep_session_message，
            // 与既有删除路径一致：P0-2 摘要缓存失效先例同款「删除后连带清理」；幂等，失败不影响主删）。
            await db.exec(
                `DELETE FROM dasep_session_message WHERE session_id IN (${ph})`,
                [...sessionIds],
            ).catch((err: unknown) => {
                log().warn('removeTeamSessions 清理镜像消息失败（不影响映射删除）', { teamId, error: String(err) })
            })
            return n
        },

        /** P2-2：删群时清该群全部 team 维度会话映射 + 镜像 + FTS（不依赖前端回 sessionIds）。 */
        async removeAllTeamSessions(teamId: string): Promise<number> {
            const rows = await db.query<{ session_id: string }>(
                "SELECT session_id FROM dasep_employee_session WHERE chat_kind = 'team' AND session_key = ?",
                [teamId],
            )
            const sessionIds = rows.map((r) => String(r.session_id))
            if (sessionIds.length === 0) return 0
            // 连带清理：FTS 索引 → 镜像消息 → 映射行（失败 warn 不阻断删群主流程）。
            await deleteFtsBySessionIds(db, sessionIds).catch((err: unknown) => {
                log().warn('removeAllTeamSessions 清理 FTS 索引失败（不影响删群）', { teamId, error: String(err) })
            })
            const ph = sessionIds.map(() => '?').join(',')
            await db.exec(
                `DELETE FROM dasep_session_message WHERE session_id IN (${ph})`,
                sessionIds,
            ).catch((err: unknown) => {
                log().warn('removeAllTeamSessions 清理镜像消息失败（不影响删群）', { teamId, error: String(err) })
            })
            await db.exec(
                "DELETE FROM dasep_employee_session WHERE chat_kind = 'team' AND session_key = ?",
                [teamId],
            )
            return sessionIds.length
        },

        /** 审计用：全部任务会话绑定（taskId → sessionId，按最近活跃倒序）。 */
        async listTaskSessions(): Promise<{ taskId: string; sessionId: string; lastActiveAt: number; cwd: string | null }[]> {
            const rows = await db.query<{ session_key: string; session_id: string; last_active_at: number; cwd: string | null }>(
                "SELECT session_key, session_id, last_active_at, cwd FROM dasep_employee_session WHERE chat_kind = 'task' ORDER BY last_active_at DESC",
            )
            return rows.map((r) => ({ taskId: r.session_key, sessionId: r.session_id, lastActiveAt: r.last_active_at, cwd: r.cwd }))
        },

        /**
         * P0-4：重构计数 +1（单条 UPDATE，避免读-改-写丢计数）。
         *
         * 只对 `status='active'` 的行生效——closed 的历史行不该被继续累计（它们不会再被投喂）。
         * 会话不存在/已关 → 影响 0 行，静默返回：计数是尽力而为的旁路，绝不能因为它失败而拖垮投递主流程。
         */
        async bumpRebuildCounter(employeeId, chatKind, field, sessionKey = ''): Promise<void> {
            const col = field === 'task' ? 'task_count' : 'turn_count'
            await db.exec(
                `UPDATE dasep_employee_session
                    SET ${col} = ${col} + 1, last_active_at = strftime('%s','now') * 1000
                  WHERE employee_id = ? AND chat_kind = ? AND session_key = ? AND status = 'active'`,
                [employeeId, chatKind, sessionKey],
            )
        },

        /** P0-4：重开会话后计数归零（`record` 覆盖 session_id 时也会走这里，保持周期干净）。 */
        async resetRebuildCounters(employeeId, chatKind, sessionKey = ''): Promise<void> {
            await db.exec(
                'UPDATE dasep_employee_session SET turn_count = 0, task_count = 0 WHERE employee_id = ? AND chat_kind = ? AND session_key = ?',
                [employeeId, chatKind, sessionKey],
            )
        },

        /**
         * 会话标题（隔离落地）：按 DSH 会话 id 写 user_title。空串/纯空白拒绝（防误清）。
         * @returns false = sessionId 不在映射表（非员工会话），调用方回落原 main.db 路径。
         */
        async setTitleBySession(sessionId, title): Promise<boolean> {
            const t = title.trim()
            if (t === '') return false
            const hit = await db.query<{ session_id: string }>(
                'SELECT session_id FROM dasep_employee_session WHERE session_id = ?',
                [sessionId],
            )
            if (hit.length === 0) return false
            await db.exec(
                'UPDATE dasep_employee_session SET user_title = ? WHERE session_id = ?',
                [t, sessionId],
            )
            return true
        },
    }
}
