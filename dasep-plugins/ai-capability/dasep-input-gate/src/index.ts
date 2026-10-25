/**
 * dasep-input-gate —— DSH 输入闸门：上下文插入 + 命令拦截/分发（装配入口）。
 *
 * 本文件只保留三件事：插件 id（`name`）、配置形态（`ProviderConfig`）、装配入口（`apply`）。
 * 通用契约在 `config.ts`，注入源在 `preference.ts` 等，启用聚合在 `providers.ts`（SECTION_PROVIDERS）。
 *
 * 职责①上下文插入：遍历 `SECTION_PROVIDERS`，把每个注入源经 `ctx.dasepSystemPrompt.section()`
 * 注册成系统提示词段；骨架不感知具体注入源内容——每个注入源在 `prepare()` 里自行判空依赖、
 * 解析配置、提供 `text`。
 * 职责②命令拦截/分发：消费 `ctx.dasepCommands`，挂 DSH 原生 `agent/pre-step` 瀑布，
 * 从聊天输入识别 `/ @ #` → 分发执行 → 按 `mode` 短路（action 不触发模型，返回 reject）
 * 或放行（intercept 插入并执行大模型 / 未命中）。
 *
 * 注入点定论：走 DSH `system-prompt/assemble` 注册段 API（官方注册名 `systemPrompt`，
 * 我们统一经 `ctx.dasepSystemPrompt.section()` 引用，service-bridge 桥接），
 * 每次模型 step 前组装并入、空段自动消失、不改 DSH 源码。
 * 判空降级：未挂 DSH（无 `ctx.dasepSystemPrompt`）→ 记 warn 跳过全部；某注入源依赖未装配 → 该源
 * `prepare` 返回 null（或抛错被 catch）→ 记 warn 跳过该段，不崩、不阻断其它注入源。
 */
import { type DasepContext, onStart, onStop } from '@dasep-ai/common'
import type { ProviderConfig } from './sections/config.ts'
import { SECTION_PROVIDERS } from './sections/providers.ts'
import { installCommandGate } from './sections/commands.ts'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-input-gate'

export function apply(ctx: DasepContext, config: ProviderConfig = {}) {
    ctx.dasepLogger?.info('已加载')

    const disposers: Array<() => void> = []

    onStart(ctx, async () => {
        // 职责②：命令拦截（agent/pre-step 瀑布，不依赖 systemPrompt）
        if (config.command_enabled !== false) {
            disposers.push(installCommandGate(ctx))
            ctx.dasepLogger?.info('命令拦截已装配（agent/pre-step）')
        }

        // 注：偏好自动收集已移至 DSH 进程侧（host/dasep-preference-collector.ts，挂真实
        // agent/pre-step）；本插件不再装配收集器（host 进程无真实 step 流程）。

        // 职责①：提示词段注入（依赖 dasepSystemPrompt，DSH 官方 systemPrompt 经 service-bridge 桥接）
        if (!ctx.dasepSystemPrompt) {
            ctx.dasepLogger?.warn('未装配 DSH 系统提示词服务（ctx.dasepSystemPrompt），跳过全部提示词段注入')
            return
        }

        for (const provider of SECTION_PROVIDERS) {
            try {
                const prepared = await provider.prepare(ctx, config)
                if (!prepared) continue
                disposers.push(
                    ctx.dasepSystemPrompt.section({ name: provider.sectionName, order: prepared.order, text: prepared.text }),
                )
                ctx.dasepLogger?.info(`提示词段已注入（${provider.sectionName}，order=${prepared.order}）`)
            } catch (err) {
                ctx.dasepLogger?.warn(`提示词段 ${provider.sectionName} 注入失败，跳过：${(err as Error)?.message ?? String(err)}`)
            }
        }
    })

    onStop(ctx, () => {
        for (const dispose of disposers.splice(0, disposers.length)) dispose()
        for (const provider of SECTION_PROVIDERS) provider.dispose?.()
    })
}
