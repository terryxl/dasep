/**
 * 提示词管理 DAO —— `createPromptStore`（复用 IAppDb/SqliteAppDb，不直接操作 node:sqlite）。
 *
 * 表：dasep_prompt（见 prompt-schema.ts，需先 ensurePromptSchema）。
 * JSON 列读出时反序列化回 `PromptRecord`；行 → 对象映射 + 枚举校验在此层完成。
 *
 * ⚠️ 解析容错：JSON 列损坏 / 状态字面量非法 → 该行跳过（读路径不因脏数据整体失败，
 * 写路径由宿主按契约序列化）。
 */
import type { CreatePromptInput, IAppDb, IPromptStore, PromptRecord, PromptScope, PromptSource, PromptState } from '@dasep-ai/common'

/** 原始行（snake_case 列 → 驼峰字段在 toPromptRecord 完成）。 */
interface RawPromptRow {
    name: string
    description: string
    content: string
    category: string | null
    tags_json: string | null
    version: string
    source: string | null
    scope: string | null
    state: string | null
    installed_by: string | null
    enabled: number
    created_at: number
    updated_at: number
}

const SOURCES: readonly PromptSource[] = ['bundled', 'official', 'team', 'community', 'user']
const SCOPES: readonly PromptScope[] = ['user', 'project', 'merchant']
const STATES: readonly PromptState[] = ['pending', 'approved', 'denied']

function parseJson<T>(raw: string | null): T | undefined {
    if (raw === null) return undefined
    try {
        return JSON.parse(raw) as T
    } catch {
        return undefined
    }
}

/** 行 → 领域对象；JSON 损坏 / 枚举非法 → undefined（读路径跳过脏行）。 */
function toPromptRecord(r: RawPromptRow): PromptRecord | undefined {
    if (!SOURCES.includes((r.source ?? 'user') as PromptSource)) return undefined
    if (!SCOPES.includes((r.scope ?? 'user') as PromptScope)) return undefined
    if (!STATES.includes((r.state ?? 'approved') as PromptState)) return undefined
    return {
        name: r.name,
        description: r.description,
        content: r.content,
        ...(r.category !== null && r.category !== '' ? { category: r.category } : {}),
        ...(r.tags_json !== null ? { tags: parseJson<string[]>(r.tags_json) } : {}),
        version: r.version,
        source: (r.source ?? 'user') as PromptSource,
        scope: (r.scope ?? 'user') as PromptScope,
        state: (r.state ?? 'approved') as PromptState,
        ...(r.installed_by !== null && r.installed_by !== '' ? { installedBy: r.installed_by } : {}),
        enabled: r.enabled === 0 ? false : true,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
    }
}

const SELECT_COLS = `name, description, content, category, tags_json, version, source, scope, state,
    installed_by, enabled, created_at, updated_at`

/** 创建提示词管理 DAO（宿主开库后调用一次，进程级单例）。 */
export function createPromptStore(db: IAppDb): IPromptStore {
    return {
        async list(): Promise<PromptRecord[]> {
            const rows = await db.query<RawPromptRow>(`SELECT ${SELECT_COLS} FROM dasep_prompt ORDER BY name`)
            const out: PromptRecord[] = []
            for (const r of rows) {
                const rec = toPromptRecord(r)
                if (rec !== undefined) out.push(rec)
            }
            return out
        },
        async getByName(name: string): Promise<PromptRecord | undefined> {
            const rows = await db.query<RawPromptRow>(`SELECT ${SELECT_COLS} FROM dasep_prompt WHERE name = ?`, [name])
            return rows.length > 0 ? toPromptRecord(rows[0]) : undefined
        },
        async upsert(input: CreatePromptInput): Promise<PromptRecord> {
            const tagsJson = input.tags !== undefined ? JSON.stringify(input.tags) : null
            await db.exec(
                `INSERT INTO dasep_prompt (
                    name, description, content, category, tags_json, version, source, scope, state, installed_by, enabled
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(name) DO UPDATE SET
                    description  = excluded.description,
                    content      = excluded.content,
                    category     = excluded.category,
                    tags_json    = excluded.tags_json,
                    version      = excluded.version,
                    source       = excluded.source,
                    scope        = excluded.scope,
                    state        = excluded.state,
                    installed_by = excluded.installed_by,
                    enabled      = excluded.enabled,
                    updated_at   = (strftime('%s','now') * 1000)`,
                [
                    input.name,
                    input.description,
                    input.content,
                    input.category ?? null,
                    tagsJson,
                    input.version ?? '1.0.0',
                    input.source ?? 'user',
                    input.scope ?? 'user',
                    input.state ?? 'approved',
                    input.installedBy ?? '',
                    input.enabled === false ? 0 : 1,
                ],
            )
            const rec = await this.getByName(input.name)
            if (rec === undefined) throw new Error(`[dasep-storage] prompt upsert 后读取失败: ${input.name}`)
            return rec
        },
        async remove(name: string): Promise<boolean> {
            const rows = await db.query<{ name: string }>('DELETE FROM dasep_prompt WHERE name = ? RETURNING name', [name])
            return rows.length > 0
        },
        async count(): Promise<number> {
            const rows = await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM dasep_prompt')
            return rows[0]?.n ?? 0
        },
    }
}
