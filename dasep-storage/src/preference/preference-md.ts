/**
 * PREFERENCE.md 的编解码（dasep-storage / preference）
 *
 * 纯函数、无 IO，单独成文件是为了能脱离磁盘直接单测——编解码是最容易
 * 「改一个正则就悄悄丢用户内容」的地方。
 *
 * ## 格式
 * 每行一条**普通文本**偏好，无标题、无分节：
 * ```
 * 以后用中文回答
 * 先给结论再解释
 * 代码里不要用拼音命名
 * ```
 *
 * ## 两条硬约束
 * 1. **不丢内容**：非空行一律作为一条偏好保留（trim 后），用户手写什么就留什么，
 *    不因「格式不对」吞掉。
 * 2. **round-trip 稳定**：`parse(render(p))` 应得到与 `p` 等价的对象，
 *    否则「读-改-写」几轮后文件会漂移。
 */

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
 * 渲染 PREFERENCE.md 全文。
 *
 * 每行一条偏好；trim 后非空的行才写入。全空返回空串（不写文件）。
 */
export function renderPreference(lines: readonly string[]): string {
    const kept: string[] = []
    for (const line of lines) {
        const t = line.trim()
        if (t !== '') kept.push(t)
    }
    if (kept.length === 0) return ''
    return kept.join('\n') + '\n'
}

/**
 * 解析 PREFERENCE.md。
 *
 * 宽容优先：按行拆分，trim 后**非空行**即是一条偏好，绝不静默丢弃任何内容。
 * 空文本 / 非字符串返回空数组。
 */
export function parsePreference(text: string): string[] {
    if (typeof text !== 'string' || text.trim() === '') return []
    const lines: string[] = []
    for (const raw of text.split(/\r?\n/)) {
        const t = raw.trim()
        if (t !== '') lines.push(t)
    }
    return lines
}
