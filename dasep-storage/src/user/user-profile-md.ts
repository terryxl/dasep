/**
 * USER.md 的 markdown 编解码（dasep-storage / user）
 *
 * 纯函数、无 IO，单独成文件是为了能脱离磁盘直接单测——编解码是最容易
 * 「改一个正则就悄悄丢用户内容」的地方。
 *
 * ## 格式
 * ```
 * # 用户画像
 *
 * ## 画像
 * - 称呼: 小龙
 *
 * ## 偏好
 * - 语言: 简体中文
 *
 * ## 备注
 * 随便写的一段话
 *
 * ## 项目背景        ← 用户自定义分节，原样保留
 * - 这条不会被解析成 KV，整段存回
 * ```
 *
 * ## 两条硬约束
 * 1. **不丢内容**：解析不出来的行一律有去处（见 `orphans` → notes、
 *    自定义分节 → extraSections），写回时原样吐出。用户可以随便手改，
 *    不能因为「格式不对」就被吞掉一段。
 * 2. **round-trip 稳定**：`parse(render(p))` 应得到与 `p` 等价的对象，
 *    否则「读-改-写」几轮后文件会漂移。
 */

import {
    USER_PROFILE_SECTIONS,
    emptyUserProfile,
    type DasepUserProfile,
} from 'dasep-common'

/** 一级标题。仅作文件标识，解析时忽略（用户改成别的也不影响）。 */
const DOC_TITLE = '用户画像'

/** `- key: value` / `- key：value` / `- * ` 前缀均可；key 取第一个冒号前的内容（value 允许含冒号） */
const KV_RE = /^\s*[-*+]\s+(.+?)\s*[:：]\s*(.*)$/
/** `## 分节标题` */
const H2_RE = /^##\s+(.+?)\s*$/

/** profile / preferences 这两个分节按 KV 解析 */
const KV_SECTION_TITLES = new Set<string>([USER_PROFILE_SECTIONS.profile, USER_PROFILE_SECTIONS.preferences])

/** 字符数（按 Unicode 码点，不是一个 emoji 算两个的 UTF-16 长度） */
export function countChars(text: string): number {
    return Array.from(text).length
}

/** 按码点截断，避免切出半个 emoji（代理对被切开会显示成乱码） */
export function truncateChars(text: string, max: number): string {
    if (max <= 0) return ''
    if (countChars(text) <= max) return text
    return Array.from(text).slice(0, max).join('')
}

/**
 * 渲染 USER.md 全文。
 *
 * 空分节不输出标题——否则一份空画像会拖着三个空标题，白占字符预算
 * （上限是拿来喂模型的，样板文字不该偷走额度）。
 * 全空时返回空串（不写文件）。
 */
export function renderUserProfile(p: DasepUserProfile): string {
    const blocks: string[] = []

    const kvBlock = (title: string, kv: Record<string, string>): void => {
        const lines = Object.entries(kv)
            .filter(([k]) => k.trim() !== '')
            .map(([k, v]) => `- ${k}: ${v}`)
        if (lines.length > 0) blocks.push(`## ${title}\n${lines.join('\n')}`)
    }

    kvBlock(USER_PROFILE_SECTIONS.profile, p.profile)
    kvBlock(USER_PROFILE_SECTIONS.preferences, p.preferences)

    if (p.notes.trim() !== '') {
        blocks.push(`## ${USER_PROFILE_SECTIONS.notes}\n${p.notes.replace(/\s+$/, '')}`)
    }

    for (const [title, body] of Object.entries(p.extraSections)) {
        if (title.trim() === '') continue
        const trimmed = body.replace(/\s+$/, '')
        blocks.push(`## ${title}\n${trimmed}`)
    }

    if (blocks.length === 0) return ''
    return `# ${DOC_TITLE}\n\n${blocks.join('\n\n')}\n`
}

/**
 * 解析 USER.md。宽容优先，任何读不懂的内容都有归宿，绝不静默丢弃。
 *
 * 归属规则：
 *   - `## 画像` / `## 偏好` 下的 `- k: v` → 对应 KV
 *   - 这两个分节下**解析不出来的非空行** → 追加进 notes（带换行，原样）
 *     （用户手滑写了段散文，收进备注总比丢掉好）
 *   - `## 备注` 下所有内容 → notes
 *   - 其它 `## xxx` → extraSections[xxx]，**原样保留**（可能是用户自定义列表/表格）
 */
export function parseUserProfile(text: string): DasepUserProfile {
    const result = emptyUserProfile()
    if (typeof text !== 'string' || text.trim() === '') return result

    // 先按分节切段：title → 原始行
    const sections: Array<{ title: string; lines: string[] }> = []
    let current: { title: string; lines: string[] } | null = null

    for (const line of text.split(/\r?\n/)) {
        const h2 = H2_RE.exec(line)
        if (h2) {
            current = { title: h2[1], lines: [] }
            sections.push(current)
            continue
        }
        if (/^#\s+/.test(line)) continue // 一级标题只是文件标识
        if (current) current.lines.push(line)
    }

    const orphans: string[] = []

    for (const sec of sections) {
        const body = sec.lines.join('\n').replace(/^\n+/, '').replace(/\s+$/, '')

        if (KV_SECTION_TITLES.has(sec.title)) {
            const target = sec.title === USER_PROFILE_SECTIONS.profile ? result.profile : result.preferences
            for (const line of sec.lines) {
                if (line.trim() === '') continue
                const m = KV_RE.exec(line)
                if (m) {
                    target[m[1].trim()] = m[2].trim()
                } else {
                    orphans.push(line.trim())
                }
            }
            continue
        }

        if (sec.title === USER_PROFILE_SECTIONS.notes) {
            result.notes = body
            continue
        }

        // 用户自定义分节：原样收下
        result.extraSections[sec.title] = body
    }

    if (orphans.length > 0) {
        const extra = orphans.join('\n')
        result.notes = result.notes === '' ? extra : `${result.notes}\n${extra}`
    }

    return result
}
