/**
 * 技能管理 DAO —— `createSkillStore`（复用 IAppDb/SqliteAppDb，不直接操作 node:sqlite）。
 *
 * 表：dasep_skill（见 skill-schema.ts，需先 ensureSkillSchema）。
 * JSON 列读出时反序列化回 `SkillRecord`；行 → 对象映射 + 枚举校验在此层完成。
 *
 * ⚠️ 解析容错：JSON 列损坏 / 状态字面量非法 → 该行跳过（读路径不因脏数据整体失败，
 * 写路径由宿主安装器按契约序列化）。
 */
import type { IAppDb, ISkillStore, SkillRecord, SkillRecordInput, SkillInvocation, SkillRisk, SkillScope, SkillSource, SkillState } from '@dasep-ai/common'

/** 原始行（snake_case 列 → 驼峰字段在 toSkillRecord 完成）。 */
interface RawSkillRow {
    name: string
    description: string
    when_to_use: string | null
    invocation_json: string | null
    source: string | null
    scope: string | null
    state: string | null
    version: string
    install_path: string
    file_hash: string
    tags_json: string | null
    risk: string | null
    installed_by: string | null
    enabled: number
    created_at: number
    updated_at: number
}

const SOURCES: readonly SkillSource[] = ['bundled', 'official', 'team', 'community', 'user']
const SCOPES: readonly SkillScope[] = ['user', 'project', 'merchant']
const STATES: readonly SkillState[] = ['installed', 'pending', 'approved', 'denied', 'update']
const RISKS: readonly SkillRisk[] = ['low', 'medium', 'high']

function parseJson<T>(raw: string | null): T | undefined {
    if (raw === null) return undefined
    try {
        return JSON.parse(raw) as T
    } catch {
        return undefined
    }
}

/** 行 → 领域对象；JSON 损坏 / 枚举非法 → undefined（读路径跳过脏行）。 */
function toSkillRecord(r: RawSkillRow): SkillRecord | undefined {
    if (!SOURCES.includes((r.source ?? 'user') as SkillSource)) return undefined
    if (!SCOPES.includes((r.scope ?? 'user') as SkillScope)) return undefined
    if (!STATES.includes((r.state ?? 'installed') as SkillState)) return undefined
    if (!RISKS.includes((r.risk ?? 'low') as SkillRisk)) return undefined
    const invocation = parseJson<SkillInvocation>(r.invocation_json) ?? { modelInvocable: true, userInvocable: true }
    return {
        name: r.name,
        description: r.description,
        ...(r.when_to_use !== null && r.when_to_use !== '' ? { whenToUse: r.when_to_use } : {}),
        invocation,
        source: (r.source ?? 'user') as SkillSource,
        scope: (r.scope ?? 'user') as SkillScope,
        state: (r.state ?? 'installed') as SkillState,
        version: r.version,
        installPath: r.install_path,
        fileHash: r.file_hash,
        ...(r.tags_json !== null ? { tags: parseJson<string[]>(r.tags_json) } : {}),
        risk: (r.risk ?? 'low') as SkillRisk,
        ...(r.installed_by !== null && r.installed_by !== '' ? { installedBy: r.installed_by } : {}),
        enabled: r.enabled === 0 ? false : true,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
    }
}

const SELECT_COLS = `name, description, when_to_use, invocation_json, source, scope, state, version,
    install_path, file_hash, tags_json, risk, installed_by, enabled, created_at, updated_at`

/** 创建技能管理 DAO（宿主开库后调用一次，进程级单例）。 */
export function createSkillStore(db: IAppDb): ISkillStore {
    return {
        async list(): Promise<SkillRecord[]> {
            const rows = await db.query<RawSkillRow>(`SELECT ${SELECT_COLS} FROM dasep_skill ORDER BY name`)
            const out: SkillRecord[] = []
            for (const r of rows) {
                const rec = toSkillRecord(r)
                if (rec !== undefined) out.push(rec)
            }
            return out
        },
        async getByName(name: string): Promise<SkillRecord | undefined> {
            const rows = await db.query<RawSkillRow>(`SELECT ${SELECT_COLS} FROM dasep_skill WHERE name = ?`, [name])
            return rows.length > 0 ? toSkillRecord(rows[0]) : undefined
        },
        async upsert(input: SkillRecordInput): Promise<SkillRecord> {
            const invocation = input.invocation ?? { modelInvocable: true, userInvocable: true }
            const tagsJson = input.tags !== undefined ? JSON.stringify(input.tags) : null
            await db.exec(
                `INSERT INTO dasep_skill (
                    name, description, when_to_use, invocation_json, source, scope, state, version,
                    install_path, file_hash, tags_json, risk, installed_by, enabled
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(name) DO UPDATE SET
                    description    = excluded.description,
                    when_to_use    = excluded.when_to_use,
                    invocation_json = excluded.invocation_json,
                    source         = excluded.source,
                    scope          = excluded.scope,
                    state          = excluded.state,
                    version        = excluded.version,
                    install_path   = excluded.install_path,
                    file_hash      = excluded.file_hash,
                    tags_json      = excluded.tags_json,
                    risk           = excluded.risk,
                    installed_by   = excluded.installed_by,
                    enabled        = excluded.enabled,
                    updated_at     = (strftime('%s','now') * 1000)`,
                [
                    input.name,
                    input.description,
                    input.whenToUse ?? null,
                    JSON.stringify(invocation),
                    input.source ?? 'user',
                    input.scope ?? 'user',
                    input.state ?? 'installed',
                    input.version ?? '0.1.0',
                    input.installPath ?? '',
                    input.fileHash ?? '',
                    tagsJson,
                    input.risk ?? 'low',
                    input.installedBy ?? '',
                    input.enabled === false ? 0 : 1,
                ],
            )
            const rec = await this.getByName(input.name)
            if (rec === undefined) throw new Error(`[dasep-storage] skill upsert 后读取失败: ${input.name}`)
            return rec
        },
        async remove(name: string): Promise<boolean> {
            const rows = await db.query<{ name: string }>('DELETE FROM dasep_skill WHERE name = ? RETURNING name', [name])
            return rows.length > 0
        },
        async count(): Promise<number> {
            const rows = await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM dasep_skill')
            return rows[0]?.n ?? 0
        },
    }
}
