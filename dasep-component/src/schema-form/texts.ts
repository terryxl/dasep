/**
 * 渲染层兜底文案。
 *
 * 为什么不从 `PageModel` 里读：`ListPageModel` / `DetailPageModel` 只带三态**布尔值**
 * （`state.loading/error/empty`），不带文案 —— 文案是展示口径，不是页面结构。
 * 宿主通常直接把 `ResolvedView.texts`（`compose` 已按 `ViewConfig.texts` 填满）透传进来覆盖。
 */

import type { ResolvedTexts } from 'dasep-common/schema'

/** 渲染层默认文案。 */
export const DEFAULT_TEXTS: ResolvedTexts = {
    empty: '暂无数据',
    loading: '加载中…',
    error: '加载失败',
    createTitle: '新建',
    editTitle: '编辑',
    submit: '保存',
}

/** 合并覆盖项：只接受非空字符串，`undefined` / `''` 不覆盖默认值。 */
export function mergeTexts(overrides?: Partial<ResolvedTexts>): ResolvedTexts {
    if (!overrides) return DEFAULT_TEXTS
    const merged: ResolvedTexts = { ...DEFAULT_TEXTS }
    for (const key of Object.keys(DEFAULT_TEXTS) as (keyof ResolvedTexts)[]) {
        const value = overrides[key]
        if (typeof value === 'string' && value !== '') merged[key] = value
    }
    return merged
}
