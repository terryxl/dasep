/**
 * 连接器管理真相源契约（dasep_connector_profile / dasep_connector_instance）——
 * 前后端 / 宿主共用类型。
 *
 * 定位：连接器 = **DSH MCP server 配置的可视化管理**（用户客户端直接连三方，DSH
 * `@deepseek-ai/dsh-mcp-client` 原生发现工具并注册进 Agent）。本库只做**管理面**：
 *
 * - `dasep_connector_profile`：连接器类型目录（预置常用 + 后期云端商户配置合并），
 *   卡片展示用；config 模板指导创建表单出字段。
 * - `dasep_connector_instance`：用户创建的实例（= 一台 MCP server 的配置），
 *   enabled 后由宿主同步成 profile 的 cordis.patch.yml `@deepseek-ai/dsh-mcp-client`
 *   条目，DSH 热重载生效 —— 工具名 `mcp__<serverName>__<tool>`。
 *
 * 与技能/提示词同库 `~/.dasep/storage/dasep.db`（dasep_ 前缀），DB 是**管理真相源**；
 * DSH 生效真相源是 cordis 配置条目（由本库 enabled 实例生成）。
 *
 * 权限分层（架构预留，本期不实现）：
 * - 本地版：enabled 直接生成配置生效，不校验；
 * - SaaS 版：host 侧在 MCP 工具调用瀑布加拦截层，权限策略由**远端商户配置**拉取；
 *   `permissionPolicy` 字段本期留空，供后期注入。
 */
import type { RiskLevel } from '../permission-approval/asset-catalog.types.ts'

/** 传输形态：stdio（本地拉起子进程）/ streamable-http（远端端点）。 */
export type ConnectorTransport = 'stdio' | 'streamable-http'

/** 来源：bundled=预置（sqlite 种子）/ cloud=云端商户配置（后期合并）/ user=用户自建。 */
export type ConnectorSource = 'bundled' | 'cloud' | 'user'

/** 作用域（预留商户统一权限配置）：user=用户级 / project=项目级 / merchant=商户级。 */
export type ConnectorScope = 'user' | 'project' | 'merchant'

/** 实例状态：created=已建未启用 / enabled=已启用（已生成 DSH 配置条目）/ disabled=已停用 / failed=连接失败。 */
export type ConnectorState = 'created' | 'enabled' | 'disabled' | 'failed'

/** 表单模板字段（config_template 数组元素）：指导创建表单出输入框。 */
export interface ConnectorFieldTemplate {
    /** 字段键（写进 configJson / credentialRef）。 */
    key: string
    /** 中文标签（如「连接地址 URL」）。 */
    label: string
    /** input type：text / password / textarea。 */
    type: 'text' | 'password' | 'textarea'
    placeholder?: string
    /** true ⇒ 属凭据（进 credentialRef，P0 明文存 DB、vault 后置）。 */
    secret?: boolean
    required?: boolean
}

/** 一个连接器类型（目录卡片）。code = 主键（kebab-case）。 */
export interface ConnectorProfile {
    /** 类型标识（kebab-case 主键），如 `mcp-memory`。 */
    code: string
    /** 展示名，如「记忆测试（MCP Reference Memory）」。 */
    name: string
    description: string
    /** 主传输形态（卡片标注）。 */
    transport: ConnectorTransport
    /** 表单模板（JSON 数组，见 {@link ConnectorFieldTemplate}）。 */
    configTemplate: ConnectorFieldTemplate[]
    /** stdio 默认命令（可被实例覆盖）。 */
    command?: string
    /** stdio 默认参数。 */
    args?: string[]
    /** stdio 额外环境变量（键名提示）。 */
    env?: Record<string, string>
    /** streamable-http 默认端点（可被实例覆盖）。 */
    url?: string
    /** streamable-http 默认请求头（键名提示）。 */
    headers?: Record<string, string>
    /** marketIcons 图标键。 */
    icon?: string
    version: string
    source: ConnectorSource
    risk: RiskLevel
    createdAt: number
    updatedAt: number
}

/** 实例实际配置（config_json，单表自包含）：按传输形态二选一。 */
export interface ConnectorInstanceConfig {
    /** stdio：本地进程。 */
    command?: string
    args?: string[]
    env?: Record<string, string>
    cwd?: string
    /** streamable-http：远端端点。 */
    url?: string
    headers?: Record<string, string>
}

/** 一个连接器实例（= 一台 MCP server 配置）。serverName = 主键（DSH namespace 规则）。 */
export interface ConnectorInstance {
    /** MCP namespace，`[A-Za-z0-9_-]{1,32}`、注册作用域内唯一；工具名前缀 `mcp__<serverName>__`。 */
    serverName: string
    /** 关联的 profile code。 */
    profileCode: string
    /** 实例展示名。 */
    name: string
    transport: ConnectorTransport
    config: ConnectorInstanceConfig
    /** 凭据引用（P0 留空；secret 字段暂存 config 内，vault 接入后迁移）。 */
    credentialRef: string
    /** SaaS 权限策略（JSON，本期空；后期由远端商户配置拉取注入）。 */
    permissionPolicy: string
    state: ConnectorState
    source: ConnectorSource
    scope: ConnectorScope
    risk: RiskLevel
    installedBy?: string
    createdAt: number
    updatedAt: number
}

/** profile 创建 / upsert 入参。 */
export interface UpsertConnectorProfileInput {
    code: string
    name: string
    description?: string
    transport?: ConnectorTransport
    configTemplate?: ConnectorFieldTemplate[]
    command?: string
    args?: string[]
    env?: Record<string, string>
    url?: string
    headers?: Record<string, string>
    icon?: string
    version?: string
    source?: ConnectorSource
    risk?: RiskLevel
}

/** 实例创建入参：serverName / profileCode / name / transport / config 必填，其余缺省走表默认。 */
export interface CreateConnectorInstanceInput {
    serverName: string
    profileCode: string
    name: string
    transport: ConnectorTransport
    config: ConnectorInstanceConfig
    credentialRef?: string
    permissionPolicy?: string
    state?: ConnectorState
    source?: ConnectorSource
    scope?: ConnectorScope
    risk?: RiskLevel
    installedBy?: string
}

/** 连接器 profile / 实例 DAO 契约（一个 DAO 管两张表）。 */
export interface IConnectorStore {
    // ---- profile 目录 ----
    listProfiles(): Promise<ConnectorProfile[]>
    getProfile(code: string): Promise<ConnectorProfile | undefined>
    upsertProfile(input: UpsertConnectorProfileInput): Promise<ConnectorProfile>
    removeProfile(code: string): Promise<boolean>
    // ---- instance ----
    listInstances(): Promise<ConnectorInstance[]>
    getInstance(serverName: string): Promise<ConnectorInstance | undefined>
    createInstance(input: CreateConnectorInstanceInput): Promise<ConnectorInstance>
    /** 更新状态 / 展示名 / 配置（不动 created_at）。 */
    updateInstance(serverName: string, patch: Partial<CreateConnectorInstanceInput>): Promise<ConnectorInstance | undefined>
    removeInstance(serverName: string): Promise<boolean>
}
