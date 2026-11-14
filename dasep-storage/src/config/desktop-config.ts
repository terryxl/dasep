/**
 * desktop-config —— 桌面端自身偏好配置（`~/.dasep/dasep-desktop/config.yml`）的**统一读写文件**。
 *
 * 定位：config.yml 涉及到的**全部 key 的读取 / 默认值叠加 / 修改**集中在本文件，
 * host 插件（dasep-config 桥 / task-center gate / dasep-effort-router / dasep-meta /
 * dasep-auto-tool-profile 等）与前端（经 dasep-config 桥）一律从这里读写，
 * **不再各自 `readConfigFile(...).xxx ?? 默认值`**。
 *
 * 归属：放在 **dasep-storage**（持久化实现层）——dasep-common 只提供纯函数契约
 * （mergePluginConfig / validatePatch），文件 IO 归本包实现。
 *
 * 复用的既有基础设施：
 *   - `@dasep-ai/common` 的 `mergePluginConfig` / `validatePatch`：默认值叠加 + 类型校验纯函数；
 *   - 本包 `./merge-config.ts` 的 `isPlainRecord` / `mergeConfigDefaults`：用户补丁优先的深合并。
 *
 * 路径：环境变量 `DASEP_DESKTOP_CONFIG` 优先，否则 `~/.dasep/dasep-desktop/config.yml`。
 *
 * 默认值口径 = 各消费者当前代码写死的 DEFAULT_*（见各 key 注释），**集中到这里**。
 *
 * ⚠️ 本文件不触碰 config.yml 的文件结构约定（顶层 key 浅深合并语义见 patchDesktopConfig）；
 *    config.yml **文件内容不被本模块改写格式**，只做读写。
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { load, dump } from 'js-yaml'
import {
    mergePluginConfig,
    validatePatch,
    defaultWorkspaceFallbackPath,
    type ConfigValue,
    type IPluginConfigSchema,
} from '@dasep-ai/common'
import { isPlainRecord, mergeConfigDefaults } from './merge-config.ts'

/* ------------------------------------------------------------------ */
/* 类型：config.yml 的类型化生效配置（全部 key 已叠加默认、已剔脏项） */
/* ------------------------------------------------------------------ */

/** 默认工作空间（设置·通用指定；config 缺失时为空对象 = 无默认）。 */
export interface DesktopDefaultWorkspace {
    path: string
    name: string
    workspaceId: string
}

/** 任务中心并发闸门：`limit: null` = 按 CPU 自动。 */
export interface DesktopTaskGate {
    enabled: boolean
    limit: number | null
}

/** 默认模型选择（defaultModels 下单个能力位，如 llm）。 */
export interface DesktopModelPick {
    id: string
    source: 'cloud' | 'local'
    cap: string
}

/** 知识库目录摄取源（一个 scope 的开关 + 目录 + 间隔）。 */
export interface DesktopKnowledgeSource {
    /** 是否启用（设置·知识库 Tab 开关；开启才拉起对应摄取进程/启动扫描）。 */
    enabled: boolean
    /** 扫描目录；空 = 未配置（不启动扫描）。 */
    dir: string
    /** 固定间隔（秒）；默认 3600（1 小时）。 */
    intervalSeconds: number
}

export interface DesktopConfig {
    /** 默认工作空间（设置·通用）。 */
    defaultWorkspace: DesktopDefaultWorkspace
    /** 模型调用链开关。 */
    modelChainEnabled: boolean
    /** 工作步骤展示模式（standard / detailed / …）。 */
    processDisplayMode: string
    /** 任务中心并发闸门配置。 */
    taskGate: DesktopTaskGate
    /** 会话默认权限模式（如 workspace-write）。 */
    defaultPermission: string
    /** 聊天文档展示模式（preview / text）。 */
    chatDocDisplay: string
    /** 执行中追加消息模式（steer=打断 / queue=排队；设置·通用，消费在 useChatSession.submit）。 */
    followupMode: string
    /** 默认模型选择（defaultModels.llm 等）。 */
    defaultModels: Record<string, unknown>
    /** 推理档位 per-model 表（key = `provider:model`，值 = auto / 档位）。 */
    reasoningEffortByModel: Record<string, string>
    /** 翻译语言。 */
    translateLang: string
    /** 聊天页面表单展示模式。 */
    chatFormDisplayMode: string
    /** 偏好：自动收集 / 注入系统提示词。 */
    preferenceInjectPrompt: boolean
    /** 偏好：启用 / 禁用个人偏好系统。 */
    preferenceEnabled: boolean
    /** 技能自动调用总开关（设置·通用）：true = 模型按 DSH 默认逻辑自动调用技能；false = 禁止自动使用，仅 / 引用可用。 */
    skillAutoInvoke: boolean
    /**
     * 审批状态轮询（设置·通用）：聊天页授权条后台拉 approval/pending 的节奏。
     * enabled 默认 false（关闭 = 空闲期零后台请求）；idleSec 空闲频率（秒），默认 30。
     * 消费在 dasep-component PermissionAskBar（每拍现读 approvalPollStore，改完即时生效）；
     * 字段级钳制（5–3600）在 store 侧做，这里只保证键放行 + 默认值。
     */
    approvalPoll: { enabled: boolean; idleSec: number }
    /** 聊天标签（config 通常缺省 → 内置默认标签）。 */
    chatTags: unknown[]
    /** 工具档（auto / manual，dasep-auto-tool-profile 读）。 */
    mode: string
    /** 知识库摄取（个人库，设置·知识库 Tab1）。 */
    knowledgePersonal: DesktopKnowledgeSource
    /** 定时批量摄取（设置·知识库 Tab2）。 */
    knowledgeDirScan: DesktopKnowledgeSource
    /**
     * 数字员工模块全局参数（设置·数字员工页写；消费归 dasep-employee 模块）。
     * ⚠️ 默认值**不在本文件**（可选模块自包含铁律：storage 不背员工默认值）——
     * 代码级默认与逐字段合并都在 dasep-employee/backend/src/domain/employee-settings.ts，
     * 这里只占位一个空对象键，让 `dasep-config/set` 的 validatePatch 放行该 key。
     */
    employeeModule: Record<string, unknown>
    /**
     * 契约生成（openapi-forge 技能）参数（设置·契约生成页写）。
     * ⚠️ 默认值**不在本文件**：类型与钳制在
     * `dasep-desktop/tools/openapi-forge/config.ts`，这里只占位一个空对象键，
     * 让 `setDesktopConfig` 的 validatePatch 放行该 key（可选能力自包含）。
     */
    openapiForge: Record<string, unknown>
}

/* ------------------------------------------------------------------ */
/* Schema：全部业务 key 的类型 + 默认值（集中于此，消费者不再 ?? default） */
/* ------------------------------------------------------------------ */

export const DESKTOP_CONFIG_SCHEMA: IPluginConfigSchema = {
    defaultWorkspace: {
        type: 'object',
        // 缺省默认 = 跨平台默认工作空间（用户没在设置里改过时回落）：
        // Windows 按 E:→D:→C: 探测第一个存在的盘符 + \dasepWorkSpace；macOS/Linux = ~/dasepWorkSpace。
        // config.yml 里的用户显式值经 mergePluginConfig 仍优先于此默认。
        default: { path: defaultWorkspaceFallbackPath(), name: '', workspaceId: '' },
        description: '默认工作空间（设置·通用）',
    },
    modelChainEnabled: { type: 'boolean', default: false, description: '模型调用链开关' },
    processDisplayMode: { type: 'string', default: 'standard', description: '工作步骤展示模式' },
    taskGate: {
        type: 'object',
        default: { enabled: true, limit: null },
        description: '任务中心并发闸门（limit: null = 按 CPU 自动）',
    },
    defaultPermission: { type: 'string', default: 'workspace-write', description: '会话默认权限模式' },
    chatDocDisplay: { type: 'string', default: 'preview', description: '聊天文档展示模式' },
    followupMode: { type: 'string', default: 'steer', description: '执行中追加消息模式（steer=打断当前轮立即处理 / queue=排到当前轮结束后自动接续；默认打断，消费在 dasep-component useChatSession.submit）' },
    defaultModels: { type: 'object', default: {}, description: '默认模型选择' },
    reasoningEffortByModel: { type: 'object', default: {}, description: '推理档位 per-model 表' },
    translateLang: { type: 'string', default: 'en', description: '翻译语言' },
    chatFormDisplayMode: { type: 'string', default: 'collapsed', description: '聊天页面表单展示模式' },
    preferenceInjectPrompt: { type: 'boolean', default: false, description: '偏好：自动收集（默认关闭，用户设置页显式开启）' },
    preferenceEnabled: { type: 'boolean', default: false, description: '偏好：启用个人偏好系统（默认关闭，与原前端 preferenceSettingsStore DEFAULT=false 一致；config.yml 现值 true 为用户显式开启）' },
    skillAutoInvoke: { type: 'boolean', default: false, description: '技能自动调用总开关（true = 模型按 DSH 默认逻辑自动调用技能；false = 禁止自动使用，仅 / 引用可用）' },
    approvalPoll: {
        type: 'object',
        default: { enabled: false, idleSec: 30 },
        description: '审批状态轮询（设置·通用）：enabled 开关（默认关闭 = 空闲期零后台请求）+ idleSec 空闲频率（秒，默认 30）；消费在 dasep-component PermissionAskBar',
    },
    chatTags: { type: 'array', default: [], description: '聊天标签（缺省用内置默认）' },
    mode: { type: 'string', default: 'auto', description: '工具档（auto / manual）' },
    knowledgePersonal: {
        type: 'object',
        default: { enabled: false, dir: '', intervalSeconds: 3600 },
        description: '知识库摄取（个人库）：开关 / 目录 / 间隔（秒，默认 3600）',
    },
    knowledgeDirScan: {
        type: 'object',
        default: { enabled: false, dir: '', intervalSeconds: 3600 },
        description: '定时批量摄取：开关 / 目录 / 间隔（秒，默认 3600）',
    },
    employeeModule: {
        type: 'object',
        default: {},
        description: '数字员工模块全局参数（默认值与合并在 dasep-employee 模块内 employee-settings.ts）',
    },
    openapiForge: {
        type: 'object',
        default: {},
        description: '契约生成（openapi-forge）参数：探测超时 / 页面归属窗口 / 登录态保留 / 语料合并 / LLM 增强',
    },
}

/* ------------------------------------------------------------------ */
/* 路径 + 底层 yaml 读写 */
/* ------------------------------------------------------------------ */

/** config.yml 绝对路径（env 优先，否则落到用户主目录下的稳定位置）。 */
export function resolveDesktopConfigPath(): string {
    const fromEnv = process.env.DASEP_DESKTOP_CONFIG
    if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim()
    return join(homedir(), '.dasep', 'dasep-desktop', 'config.yml')
}

/** 读 config.yml 原始对象（缺文件 / 损坏 / 非对象一律回落空对象，不抛错）。 */
export function readDesktopConfigRaw(path: string = resolveDesktopConfigPath()): Record<string, unknown> {
    try {
        if (!existsSync(path)) return {}
        const raw = readFileSync(path, 'utf8')
        if (raw.trim() === '') return {}
        const parsed: unknown = load(raw)
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
        return parsed as Record<string, unknown>
    } catch {
        return {}
    }
}

/**
 * 原子落盘（tmp 写再 rename）：先深合并用户补丁到现有配置，再整体写回。
 * 失败抛给调用方（由它决定回 500 还是记日志降级）。
 */
export function writeDesktopConfigRaw(
    next: Record<string, unknown>,
    path: string = resolveDesktopConfigPath(),
): void {
    const dir = dirname(path)
    mkdirSync(dir, { recursive: true })
    const tmp = `${path}.${process.pid}.tmp`
    writeFileSync(tmp, dump(next, { indent: 2 }), 'utf8')
    renameSync(tmp, path)
}

/* ------------------------------------------------------------------ */
/* 统一读取 / 修改入口 */
/* ------------------------------------------------------------------ */

/** 读 config.yml → 类型化生效配置（默认值叠加 + 脏项剔除，不抛错）。 */
export function readDesktopConfig(path?: string): DesktopConfig {
    const { value } = mergePluginConfig(DESKTOP_CONFIG_SCHEMA, readDesktopConfigRaw(path) as Record<string, ConfigValue>)
    return value as unknown as DesktopConfig
}

/**
 * 校验并规范化待写入的 config.yml 补丁（写路径：比读更严格，非法项整体拒绝并抛错）。
 * 值为 undefined 的 key 表示删除（回落默认）。返回可安全落盘的顶层键值。
 */
export function validateDesktopConfigPatch(patch: Record<string, unknown>): Record<string, unknown> {
    return validatePatch(DESKTOP_CONFIG_SCHEMA, patch as Record<string, ConfigValue | undefined>)
}

/**
 * 修改 config.yml：schema 校验补丁 → 深合并（用户补丁优先、未涉及字段保留）→ 原子落盘。
 * 返回合并后的类型化生效配置。校验失败抛错（不落盘）。
 */
export function patchDesktopConfig(patch: Record<string, unknown>, path?: string): DesktopConfig {
    const clean = validateDesktopConfigPatch(patch)
    const current = readDesktopConfigRaw(path)
    // 深合并：用户补丁（clean）优先，未涉及的现有键保留（isPlainRecord 保证普通对象）
    const next = isPlainRecord(current) ? mergeConfigDefaults(current, clean) : clean
    writeDesktopConfigRaw(next as Record<string, unknown>, path)
    return readDesktopConfig(path)
}
