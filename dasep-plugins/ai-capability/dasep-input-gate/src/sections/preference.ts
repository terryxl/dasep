/**
 * 偏好注入源（preference）：把 `~/.dasep/storage/PREFERENCE.md` 现取为系统提示词段。
 *
 * 在 `prepare()` 里完成：依赖判空（ctx.dasepPreference）、配置解析（插件 yml > app.json
 * `preference` 段 > 默认）。返回的 `text` 为同步函数，每次组装系统提示词时现取：
 *   1) 热读桌面端总开关——config.yml `preferenceEnabled`（设置页「启用 / 禁用」写入），
 *      **即时生效、无需重启**；
 *   2) 无桌面覆盖时回落插件 yml / app.json 的 `enabled`；
 *   3) 关闭 → 返回空串（段自动消失，不注入）；否则 `renderSync` 现取偏好（去换行、
 *      截断；空偏好同样返回空文本，段自动消失）。
 *
 * 开关职责划分（与 DSH 侧自动收集 dasep-preference-collector.ts 对齐）：
 *   - `preferenceEnabled`（启用 / 禁用）= 总开关：同时 gate 注入（本文件）与自动收集；
 *   - `preferenceInjectPrompt`（自动收集）= 只控制**自动提取**（DSH 侧收集器），
 *     不影响已存偏好的注入。
 *
 * 开关为什么放 text() 而不是 prepare()：prepare 只在 DSH 启动装配时执行一次，
 * 开关在那里判断 = 改配置要重启才生效。text() 每个模型 step 前都会执行，
 * 同步读一次几 KB 的 config.yml，成本可忽略，换来开关零重启生效。
 */
import { homedir } from 'node:os'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type DasepContext, type IPreferenceConfig, DEFAULT_PREFERENCE_CONFIG, normalizePreferenceConfig } from '@dasep-ai/common'
import type { PreparedSection, PromptSectionProvider, ProviderConfig } from './config.ts'

/** 插件 yml 中 preference 相关覆盖项（属性名与 yml key 对应；缺省回落 app.json / 默认） */
interface PreferenceInjectConfig {
    inject_prompt?: boolean
    prompt_order?: number
    max_chars?: number
}

/** 桌面端偏好配置 yml 绝对路径（与 host/bootstrap.ts 同口径：env 优先）。 */
function desktopConfigPath(): string {
    const fromEnv = process.env.DASEP_DESKTOP_CONFIG
    if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim()
    return join(homedir(), '.dasep', 'dasep-desktop', 'config.yml')
}

/**
 * 同步热读 config.yml 的两个顶层布尔开关（设置页「我的偏好」写入）。
 * 读不出 / 文件缺失 / 键缺失 → 对应项回落 undefined（调用方再用 cfg 默认）。
 * 不抛错——配置写坏不阻断注入（默认关闭语义，用户显式开启后生效）。
 */
export function readDesktopSwitches(): { enabled?: boolean; injectPrompt?: boolean } {
    try {
        const path = desktopConfigPath()
        if (!existsSync(path)) return {}
        const text = readFileSync(path, 'utf8')
        const pick = (key: string): boolean | undefined => {
            const m = text.match(new RegExp(`^\\s*${key}\\s*:\\s*(true|false)\\s*$`, 'm'))
            if (!m) return undefined
            return m[1] === 'true'
        }
        return { enabled: pick('preferenceEnabled'), injectPrompt: pick('preferenceInjectPrompt') }
    } catch {
        return {}
    }
}

/** 偏好注入源 */
export const preferenceProvider: PromptSectionProvider = {
    // 注：原 `/preference` 命令已删除（2026-10），id 仅作日志/诊断语义标识；
    // sectionName 必须与 DSH 侧装配桥 dasep-preference-inject.ts 的 SECTION_NAME 保持一致。
    id: 'preference',
    sectionName: 'dasep:preference',
    async prepare(ctx, config): Promise<PreparedSection | null> {
        const cfg = await resolvePreferenceConfig(ctx, config)

        // 此处只做「装配级」判空：存储未装配（宿主未注入 ctx.dasepPreference）→ 跳过。
        // enabled **不**在这里判断——那是启动装配级，改配置要重启才生效；统一下沉到
        // text() 每次现取（上面 readDesktopSwitches 热读 config.yml）。
        if (!ctx.dasepPreference) {
            ctx.dasepLogger?.warn('未装配偏好存储（ctx.dasepPreference），跳过偏好注入')
            return null
        }

        // text 为同步函数：每次组装时热读总开关（config.yml，即时生效）+ 现取偏好内容。
        // 注：「自动收集」开关（injectPrompt）不 gate 注入——已存偏好照常生效，
        // 它只控制 DSH 侧收集器（dasep-preference-collector.ts）的自动提取。
        return {
            order: cfg.promptOrder,
            text: () => {
                const sw = readDesktopSwitches()
                const enabled = sw.enabled ?? cfg.enabled
                if (!enabled) return ''
                return ctx.dasepPreference!.renderSync({ maxChars: cfg.maxChars }).text
            },
        }
    },
}

/**
 * 解析偏好生效配置：插件 yml（PreferenceInjectConfig）> app.json `preference` 段
 * （经 ctx.dasepConfig）> 默认。读不出来回落默认，不抛错——配置写坏不阻断个性化（R4）。
 */
async function resolvePreferenceConfig(ctx: DasepContext, config: ProviderConfig): Promise<IPreferenceConfig> {
    let fromApp: IPreferenceConfig = DEFAULT_PREFERENCE_CONFIG
    if (ctx.dasepConfig) {
        try {
            const g = await ctx.dasepConfig.get<Record<string, unknown>>('preference')
            fromApp = normalizePreferenceConfig(g)
        } catch {
            fromApp = DEFAULT_PREFERENCE_CONFIG
        }
    }
    const pref = config as PreferenceInjectConfig
    return {
        ...fromApp,
        maxChars: typeof pref.max_chars === 'number' && pref.max_chars > 0
            ? pref.max_chars : fromApp.maxChars,
        injectPrompt: pref.inject_prompt ?? fromApp.injectPrompt,
        promptOrder: pref.prompt_order ?? fromApp.promptOrder,
    }
}
