/**
 * 注入源聚合：当前启用的系统提示词注入源列表。
 *
 * 新增注入源：新写一个 ts 实现 `PromptSectionProvider`（见 config.ts），并加入此列表——
 * 骨架（index.ts）遍历它注册，无需改动装配逻辑。
 */
import type { PromptSectionProvider } from './config.ts'
import { preferenceProvider } from './preference.ts'

/** 已启用的注入源。骨架只消费此列表做装配。 */
export const SECTION_PROVIDERS: readonly PromptSectionProvider[] = [preferenceProvider]
