/**
 * 连接器管理 DAO —— `createConnectorStore`（复用 IAppDb/SqliteAppDb，不直接操作 node:sqlite）。
 *
 * 表：dasep_connector_profile + dasep_connector_instance（见 connector-schema.ts，
 * 需先 ensureConnectorSchema）。
 * JSON 列读出时反序列化回领域对象；行 → 对象映射 + 枚举校验在此层完成。
 *
 * ⚠️ 解析容错：JSON 列损坏 / 状态字面量非法 → 该行跳过（读路径不因脏数据整体失败，
 * 写路径由宿主按契约序列化）。
 */
import type {
    ConnectorInstance,
    ConnectorInstanceConfig,
    ConnectorProfile,
    ConnectorScope,
    ConnectorSource,
    ConnectorState,
    ConnectorTransport,
    CreateConnectorInstanceInput,
    IAppDb,
    IConnectorStore,
    RiskLevel,
    UpsertConnectorProfileInput,
} from '@dasep-ai/common'

// ---------------------------------------------------------------------------
// profile 行映射
// ---------------------------------------------------------------------------

interface RawProfileRow {
    code: string
    name: string
    description: string
    transport: string
    config_template: string
    command: string | null
    args_json: string | null
    env_json: string | null
    url: string | null
    headers_json: string | null
    icon: string | null
    version: string
    source: string | null
    risk: string | null
    created_at: number
    updated_at: number
}

const TRANSPORTS: readonly ConnectorTransport[] = ['stdio', 'streamable-http']
const SOURCES: readonly ConnectorSource[] = ['bundled', 'cloud', 'user']
const SCOPES: readonly ConnectorScope[] = ['user', 'project', 'merchant']
const STATES: readonly ConnectorState[] = ['created', 'enabled', 'disabled', 'failed']
const RISKS: readonly RiskLevel[] = ['low', 'medium', 'high']

function parseJson<T>(raw: string | null): T | undefined {
    if (raw === null) return undefined
    try {
        return JSON.parse(raw) as T
    } catch {
        return undefined
    }
}

function toProfile(r: RawProfileRow): ConnectorProfile | undefined {
    if (!TRANSPORTS.includes((r.transport ?? 'stdio') as ConnectorTransport)) return undefined
    if (!SOURCES.includes((r.source ?? 'bundled') as ConnectorSource)) return undefined
    if (!RISKS.includes((r.risk ?? 'low') as RiskLevel)) return undefined
    return {
        code: r.code,
        name: r.name,
        description: r.description,
        transport: (r.transport ?? 'stdio') as ConnectorTransport,
        configTemplate: parseJson<ConnectorProfile['configTemplate']>(r.config_template) ?? [],
        ...(r.command !== null && r.command !== '' ? { command: r.command } : {}),
        ...(r.args_json !== null ? { args: parseJson<string[]>(r.args_json) } : {}),
        ...(r.env_json !== null ? { env: parseJson<Record<string, string>>(r.env_json) } : {}),
        ...(r.url !== null && r.url !== '' ? { url: r.url } : {}),
        ...(r.headers_json !== null ? { headers: parseJson<Record<string, string>>(r.headers_json) } : {}),
        ...(r.icon !== null && r.icon !== '' ? { icon: r.icon } : {}),
        version: r.version,
        source: (r.source ?? 'bundled') as ConnectorSource,
        risk: (r.risk ?? 'low') as RiskLevel,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
    }
}

const PROFILE_COLS = `code, name, description, transport, config_template, command, args_json, env_json,
    url, headers_json, icon, version, source, risk, created_at, updated_at`

// ---------------------------------------------------------------------------
// instance 行映射
// ---------------------------------------------------------------------------

interface RawInstanceRow {
    server_name: string
    profile_code: string
    name: string
    transport: string
    config_json: string
    credential_ref: string
    permission_policy: string | null
    state: string
    source: string | null
    scope: string | null
    risk: string | null
    installed_by: string | null
    created_at: number
    updated_at: number
}

function toInstance(r: RawInstanceRow): ConnectorInstance | undefined {
    if (!TRANSPORTS.includes((r.transport ?? 'stdio') as ConnectorTransport)) return undefined
    if (!STATES.includes((r.state ?? 'created') as ConnectorState)) return undefined
    if (!SOURCES.includes((r.source ?? 'user') as ConnectorSource)) return undefined
    if (!SCOPES.includes((r.scope ?? 'user') as ConnectorScope)) return undefined
    if (!RISKS.includes((r.risk ?? 'low') as RiskLevel)) return undefined
    return {
        serverName: r.server_name,
        profileCode: r.profile_code,
        name: r.name,
        transport: (r.transport ?? 'stdio') as ConnectorTransport,
        config: parseJson<ConnectorInstanceConfig>(r.config_json) ?? {},
        credentialRef: r.credential_ref,
        permissionPolicy: r.permission_policy ?? '',
        state: (r.state ?? 'created') as ConnectorState,
        source: (r.source ?? 'user') as ConnectorSource,
        scope: (r.scope ?? 'user') as ConnectorScope,
        risk: (r.risk ?? 'low') as RiskLevel,
        ...(r.installed_by !== null && r.installed_by !== '' ? { installedBy: r.installed_by } : {}),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
    }
}

const INSTANCE_COLS = `server_name, profile_code, name, transport, config_json, credential_ref,
    permission_policy, state, source, scope, risk, installed_by, created_at, updated_at`

// ---------------------------------------------------------------------------
// DAO
// ---------------------------------------------------------------------------

/** 创建连接器管理 DAO（宿主开库后调用一次，进程级单例；profile + instance 两张表）。 */
export function createConnectorStore(db: IAppDb): IConnectorStore {
    return {
        // ---- profile 目录 ----
        async listProfiles(): Promise<ConnectorProfile[]> {
            const rows = await db.query<RawProfileRow>(`SELECT ${PROFILE_COLS} FROM dasep_connector_profile ORDER BY code`)
            const out: ConnectorProfile[] = []
            for (const r of rows) {
                const rec = toProfile(r)
                if (rec !== undefined) out.push(rec)
            }
            return out
        },
        async getProfile(code: string): Promise<ConnectorProfile | undefined> {
            const rows = await db.query<RawProfileRow>(`SELECT ${PROFILE_COLS} FROM dasep_connector_profile WHERE code = ?`, [code])
            return rows.length > 0 ? toProfile(rows[0]) : undefined
        },
        async upsertProfile(input: UpsertConnectorProfileInput): Promise<ConnectorProfile> {
            await db.exec(
                `INSERT INTO dasep_connector_profile (
                    code, name, description, transport, config_template, command, args_json, env_json,
                    url, headers_json, icon, version, source, risk
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(code) DO UPDATE SET
                    name            = excluded.name,
                    description     = excluded.description,
                    transport       = excluded.transport,
                    config_template = excluded.config_template,
                    command         = excluded.command,
                    args_json       = excluded.args_json,
                    env_json        = excluded.env_json,
                    url             = excluded.url,
                    headers_json    = excluded.headers_json,
                    icon            = excluded.icon,
                    version         = excluded.version,
                    source          = excluded.source,
                    risk            = excluded.risk,
                    updated_at      = (strftime('%s','now') * 1000)`,
                [
                    input.code,
                    input.name,
                    input.description ?? '',
                    input.transport ?? 'stdio',
                    input.configTemplate !== undefined ? JSON.stringify(input.configTemplate) : '[]',
                    input.command ?? null,
                    input.args !== undefined ? JSON.stringify(input.args) : '[]',
                    input.env !== undefined ? JSON.stringify(input.env) : '{}',
                    input.url ?? null,
                    input.headers !== undefined ? JSON.stringify(input.headers) : '{}',
                    input.icon ?? 'plug',
                    input.version ?? '1.0.0',
                    input.source ?? 'bundled',
                    input.risk ?? 'low',
                ],
            )
            const rec = await this.getProfile(input.code)
            if (rec === undefined) throw new Error(`[dasep-storage] profile upsert 后读取失败: ${input.code}`)
            return rec
        },
        async removeProfile(code: string): Promise<boolean> {
            const rows = await db.query<{ code: string }>(
                'DELETE FROM dasep_connector_profile WHERE code = ? RETURNING code',
                [code],
            )
            return rows.length > 0
        },
        // ---- instance ----
        async listInstances(): Promise<ConnectorInstance[]> {
            const rows = await db.query<RawInstanceRow>(`SELECT ${INSTANCE_COLS} FROM dasep_connector_instance ORDER BY server_name`)
            const out: ConnectorInstance[] = []
            for (const r of rows) {
                const rec = toInstance(r)
                if (rec !== undefined) out.push(rec)
            }
            return out
        },
        async getInstance(serverName: string): Promise<ConnectorInstance | undefined> {
            const rows = await db.query<RawInstanceRow>(
                `SELECT ${INSTANCE_COLS} FROM dasep_connector_instance WHERE server_name = ?`,
                [serverName],
            )
            return rows.length > 0 ? toInstance(rows[0]) : undefined
        },
        async createInstance(input: CreateConnectorInstanceInput): Promise<ConnectorInstance> {
            await db.exec(
                `INSERT INTO dasep_connector_instance (
                    server_name, profile_code, name, transport, config_json, credential_ref,
                    permission_policy, state, source, scope, risk, installed_by
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    input.serverName,
                    input.profileCode,
                    input.name,
                    input.transport,
                    JSON.stringify(input.config),
                    input.credentialRef ?? '',
                    input.permissionPolicy ?? '',
                    input.state ?? 'created',
                    input.source ?? 'user',
                    input.scope ?? 'user',
                    input.risk ?? 'low',
                    input.installedBy ?? '',
                ],
            )
            const rec = await this.getInstance(input.serverName)
            if (rec === undefined) throw new Error(`[dasep-storage] instance 创建后读取失败: ${input.serverName}`)
            return rec
        },
        async updateInstance(serverName: string, patch: Partial<CreateConnectorInstanceInput>): Promise<ConnectorInstance | undefined> {
            const cur = await this.getInstance(serverName)
            if (cur === undefined) return undefined
            const next: CreateConnectorInstanceInput = {
                serverName,
                profileCode: patch.profileCode ?? cur.profileCode,
                name: patch.name ?? cur.name,
                transport: patch.transport ?? cur.transport,
                config: patch.config ?? cur.config,
                credentialRef: patch.credentialRef ?? cur.credentialRef,
                permissionPolicy: patch.permissionPolicy ?? cur.permissionPolicy,
                state: patch.state ?? cur.state,
                source: patch.source ?? cur.source,
                scope: patch.scope ?? cur.scope,
                risk: patch.risk ?? cur.risk,
                installedBy: patch.installedBy ?? cur.installedBy,
            }
            await db.exec(
                `UPDATE dasep_connector_instance SET
                    profile_code = ?, name = ?, transport = ?, config_json = ?, credential_ref = ?,
                    permission_policy = ?, state = ?, source = ?, scope = ?, risk = ?, installed_by = ?,
                    updated_at = (strftime('%s','now') * 1000)
                WHERE server_name = ?`,
                [
                    next.profileCode,
                    next.name,
                    next.transport,
                    JSON.stringify(next.config),
                    next.credentialRef ?? '',
                    next.permissionPolicy ?? '',
                    next.state ?? cur.state,
                    next.source ?? cur.source,
                    next.scope ?? cur.scope,
                    next.risk ?? cur.risk,
                    next.installedBy ?? cur.installedBy ?? '',
                    serverName,
                ],
            )
            return await this.getInstance(serverName)
        },
        async removeInstance(serverName: string): Promise<boolean> {
            const rows = await db.query<{ server_name: string }>(
                'DELETE FROM dasep_connector_instance WHERE server_name = ? RETURNING server_name',
                [serverName],
            )
            return rows.length > 0
        },
    }
}
