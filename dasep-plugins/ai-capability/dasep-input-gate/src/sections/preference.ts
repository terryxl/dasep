/**
 * 偏好注入源（preference）：把 `~/.dasep/storage/PREFERENCE.md` 现取为系统提示词段。
 *
 * 在 `prepare()` 里完成：启动级开关（preference.enabled）、注入开关（injectPrompt）、依赖判空
 * （ctx.dasepPreference）、配置解析（插件 yml > app.json `preference` 段 > 默认）。返回的
 * `text` 为同步函数，每次组装系统提示词时现取 `renderSync`（去换行、截断；空偏好返回空文本，
 * 段在渲染时自动消失）。
 */
import type { DasepContext, IPreferenceConfig } from 'dasep-common'
import {
    DEFAULT_PREFERENCE_CONFIG, normalizePreferenceConfig,
    PREFERENCE_COMMAND_NAME, PREFERENCE_SECTION_NAME,
} from 'dasep-common'
import type { PreparedSection, PromptSectionProvider, ProviderConfig } from './config.ts'

/** 插件 yml 中 preference 相关覆盖项（属性名与 yml key 对应；缺省回落 app.json / 默认） */
interface PreferenceInjectConfig {
    inject_prompt?: boolean
    prompt_order?: number
    max_chars?: number
}

/** 偏好注入源 */
export const preferenceProvider: PromptSectionProvider = {
    // 复用命令层共享标识（dasep-common/src/command/config.ts），避免与 /preference 命令重复硬编码：
    //  - id = 偏好命令名 PREFERENCE_COMMAND_NAME（'preference'）
    //  - sectionName = 偏好提示词段名 PREFERENCE_SECTION_NAME（'dasep:preference'，由命令名派生）
    id: PREFERENCE_COMMAND_NAME,
    sectionName: PREFERENCE_SECTION_NAME,
    async prepare(ctx, config): Promise<PreparedSection | null> {
        const cfg = await resolvePreferenceConfig(ctx, config)

        // 启动级开关：preference.enabled=false → 整个偏好系统禁用（宿主也不装配
        // ctx.dasepPreference）。这里在判空之前静默跳过——用户主动禁用，不该误报 warn。
        if (!cfg.enabled) {
            ctx.dasepLogger?.info('偏好系统已禁用（preference.enabled=false），不注入')
            return null
        }
        if (!cfg.injectPrompt) {
            ctx.dasepLogger?.info('偏好注入已关闭（injectPrompt=false）')
            return null
        }
        if (!ctx.dasepPreference) {
            ctx.dasepLogger?.warn('未装配偏好存储（ctx.dasepPreference），跳过偏好注入')
            return null
        }

        // text 为同步函数：每次组装时现取 PREFERENCE.md（偏好更新即时生效）。
        return {
            order: cfg.promptOrder,
            text: () => ctx.dasepPreference!.renderSync({ maxChars: cfg.maxChars }).text,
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
