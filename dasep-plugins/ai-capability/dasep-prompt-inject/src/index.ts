/**
 * dasep-prompt-inject —— 用户偏好注入
 *
 * 把 `~/.dasep/storage/USER.md`（用户画像与偏好）**自动加进每次大模型调用的系统
 * 提示词**。这是用户要求的能力：USER.md 每行一条偏好，提取（`UserProfileStore.render`）
 * 早已就绪，本插件负责把那段文本接到 DSH 的提示词组装面。
 *
 * ## 注入点：DSH `ctx.systemPrompt.section()`（官方接缝，不改 DSH 源码）
 *
 * 走 `system-prompt/assemble` 的**注册段** API，而不是 agent/pre-step / hook-router：
 *  - DSH 在**每次模型 step 前的派生步骤**组装系统提示词（`system-prompt/assemble`
 *    waterfall），`section()` 注册的段按 `order` 排序并入——天然"每次大模型调用都带"；
 *  - `text` 支持**同步函数**（每次组装时求值），我们经 `renderSync()` 现取 USER.md，
 *    偏好更新**即时生效**，无需重启、无需再动 DSH；
 *  - 空文本段在渲染时自动消失——画像为空时自动不注入，无需特殊分支。
 *
 * 对比「hook-router 升级成 agent/pre-step waterfall 改写」的旧方案（见会话历史）：
 *  `agent/pre-step` 载荷是 agent/turn，改写 messages 要绕进 DSH 会话结构且要多插件
 *  抢占 waterfall；而 `system-prompt/assemble` 是 DSH 专为组装提示词预留的面，语义
 *  更准、改动更小、还不碰 dasep 的 hook-router 发射端。故采用本方案。
 *
 * ## 配置（优先级：插件 config > app.json `userProfile` 段 > 默认）
 *
 *  - `injectPrompt`（默认 true）：关闭后偏好仍可读写，只是不进 prompt；
 *  - `promptOrder`（默认 100）：段在系统提示词中的排序位，越小越靠前；
 *  - `maxChars`（默认 1375）：注入文本字符上限，超出截断。
 * 三个字段与 `app.json` 的 `userProfile` 节点同义（见 dasep-common normalizeUserProfileConfig）。
 *
 * ## 判空降级
 *
 *  - 未挂 DSH（本地单机，无 `ctx.systemPrompt`）→ 记 warn 跳过注入，不崩；
 *  - 宿主未装配 `ctx.dasepUserProfile` → 记 warn 跳过注入，不崩；
 *  - 配置读不出来 → 回落默认，注入照常（配置写坏不阻断个性化）。
 */

import type { DasepContext, IUserProfileConfig } from 'dasep-common'
import { DEFAULT_USER_PROFILE_CONFIG, normalizeUserProfileConfig, onStart, onStop } from 'dasep-common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-prompt-inject'

/** cordis.yml 中声明的全部配置项（属性名与 yml key 一一对应） */
export interface PromptInjectConfig {
    /** 是否注入（app.json userProfile.injectPrompt 同义） */
    inject_prompt?: boolean
    /** 系统提示词段排序位（app.json userProfile.promptOrder 同义） */
    prompt_order?: number
    /** 注入文本字符上限（app.json userProfile.maxChars 同义） */
    max_chars?: number
}

/** 注入段名。唯一、带 `dasep:` 前缀，防与 DSH 一/三方段冲突（重复注册会抛错）。 */
const SECTION_NAME = 'dasep:user-profile'

export function apply(ctx: DasepContext, config: PromptInjectConfig = {}) {
    ctx.dasepLogger?.info('已加载')

    let disposeSection: (() => void) | undefined

    onStart(ctx, async () => {
        const cfg = await resolvePromptConfig(ctx, config)

        // 启动级开关：userProfile.enabled=false → 整个用户偏好禁用。此时宿主也不装配
        // ctx.dasepUserProfile，这里在判空之前静默跳过（用户主动禁用，不该误报 warn）。
        if (!cfg.enabled) {
            ctx.dasepLogger?.info('用户偏好系统已禁用（userProfile.enabled=false），不注入')
            return
        }
        if (!cfg.injectPrompt) {
            ctx.dasepLogger?.info('用户偏好注入已关闭（injectPrompt=false）')
            return
        }
        if (!ctx.systemPrompt) {
            ctx.dasepLogger?.warn('未装配 DSH 系统提示词服务（ctx.systemPrompt），跳过用户偏好注入')
            return
        }
        if (!ctx.dasepUserProfile) {
            ctx.dasepLogger?.warn('未装配用户画像存储（ctx.dasepUserProfile），跳过用户偏好注入')
            return
        }

        // text 为同步函数：每次组装系统提示词时现取 USER.md（偏好更新即时生效）。
        // renderSync 空画像返回空文本 → DSH 渲染时空段自动消失。
        disposeSection = ctx.systemPrompt.section({
            name: SECTION_NAME,
            order: cfg.promptOrder,
            text: () => ctx.dasepUserProfile!.renderSync({ maxChars: cfg.maxChars }).text,
        })
        ctx.dasepLogger?.info(`用户偏好已注入系统提示词（段 ${SECTION_NAME}，order=${cfg.promptOrder}）`)
    })

    onStop(ctx, () => {
        disposeSection?.()
        disposeSection = undefined
    })
}

/**
 * 解析生效配置：插件 config > app.json `userProfile` 段（经 `ctx.dasepConfig`）> 默认。
 * 读不出来回落默认，不抛错——配置写坏不阻断个性化（R4 / 防御式降级）。
 */
async function resolvePromptConfig(
    ctx: DasepContext,
    config: PromptInjectConfig,
): Promise<IUserProfileConfig> {
    let fromApp: IUserProfileConfig = DEFAULT_USER_PROFILE_CONFIG
    if (ctx.dasepConfig) {
        try {
            const g = await ctx.dasepConfig.get<Record<string, unknown>>('userProfile')
            fromApp = normalizeUserProfileConfig(g)
        } catch {
            fromApp = DEFAULT_USER_PROFILE_CONFIG
        }
    }
    return {
        ...fromApp,
        maxChars: typeof config.max_chars === 'number' && config.max_chars > 0
            ? config.max_chars : fromApp.maxChars,
        injectPrompt: config.inject_prompt ?? fromApp.injectPrompt,
        promptOrder: config.prompt_order ?? fromApp.promptOrder,
    }
}
