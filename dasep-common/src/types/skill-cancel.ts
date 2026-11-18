/**
 * 「显式关闭技能」命令表 + 判定（**无状态**，宿主与前端 UI 共用）。
 *
 * 独立成文件的原因：前端 `dasep-component` 打包时 `@dasep-ai/common` 解析到
 * `dist/ui/index.js`（不是 `dist/index.js`），把这条常量塞在 `skill-ref-store.ts`
 * 里（那个文件带进程内 Map）会导致两层问题：① UI 入口拿不到导出（vite 直接报
 * `"SKILL_CANCEL_COMMANDS" is not exported by dist/ui/index.js`）；② 浏览器包里多出一份
 * 毫无意义的技能激活 Map，容易被误当成与宿主共享的真源。
 */

/** 显式关闭技能的文本命令（前端拦截后不下发给模型，这里只做后端兜底识别）。 */
export const SKILL_CANCEL_COMMANDS: readonly string[] = [
    '/关闭技能',
    '/退出技能',
    '/关闭所有技能',
    '/skill-off',
    '/close-skill',
]

/** 文本是否是「显式关闭技能」。只认**整条**命令（可带前后空白），不做包含匹配。 */
export function isSkillCancelText(text: string): boolean {
    const cmd = String(text ?? '').trim().split(/\s+/)[0] ?? ''
    return SKILL_CANCEL_COMMANDS.includes(cmd)
}
