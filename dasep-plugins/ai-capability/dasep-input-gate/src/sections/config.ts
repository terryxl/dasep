/**
 * dasep-input-gate 通用契约：配置项、接口、常量。
 *
 * 骨架（index.ts）只消费这里的接口做装配，不感知具体注入源；每个注入源（preference.ts 等）
 * 各自实现 `PromptSectionProvider`——新注入源 = 新写一个 ts 文件并加入 `SECTION_PROVIDERS`。
 */
import type { DasepContext } from '@dasep-ai/common'

/** 一次注册所需的段信息（`prepare` 的产物；返回 `null` 表示跳过注册） */
export interface PreparedSection {
    /** 段在系统提示词中的排序位（越小越靠前） */
    order: number
    /** 每次组装系统提示词时现取的同步函数（源更新即时生效） */
    text: () => string
}

/** 系统提示词注入源。新增注入源：新写一个 ts 实现本接口，并加入 `SECTION_PROVIDERS`。 */
export interface PromptSectionProvider {
    /** 唯一 id（日志 / 诊断） */
    readonly id: string
    /** 段名：唯一、带 `dasep:` 前缀，防与 DSH 一/三方段冲突（重复注册抛错） */
    readonly sectionName: string
    /**
     * 准备注册：判空自身依赖 + 解析生效配置。
     * 返回 `null` → 跳过注册（provider 内部已记日志：禁用 / 依赖未装配 / 注入关闭）；
     * 抛错 → 骨架 catch 记 warn 跳过该段，不阻断其它注入源。
     */
    prepare(ctx: DasepContext, config: ProviderConfig): Promise<PreparedSection | null> | PreparedSection | null
    /** 段注销后的额外清理（可选） */
    dispose?(): void
}

/** 插件 apply 收到的统一配置形态（cordis yml → 扁平对象，各 provider 自取所需字段） */
export type ProviderConfig = Record<string, unknown>
