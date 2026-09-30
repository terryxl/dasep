/** OOXML/ODF XML 文本抽取共享辅助（pptx/odt 解析用）。 */

/** 解码 XML 实体（&amp; &lt; &gt; &quot; &apos; 与数字/hex 实体）。 */
export function decodeXmlEntities(s: string): string {
    return s
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&#x([0-9a-fA-F]+);/g, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
        .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(parseInt(d, 10)))
        .replace(/&amp;/g, '&')
}

/** 去掉一段 XML 内的全部标签并解码实体（取纯文本）。 */
export function stripXmlTags(xml: string): string {
    return decodeXmlEntities(xml.replace(/<[^>]+>/g, ''))
}

/**
 * 抽取块级元素文本（如 `<text:p>` 段落），按块分行返回（空块忽略）。
 * 传入的 xml 片段里不能含同名自闭合元素（调用方先清理）。
 */
export function extractBlocks(xml: string, tag: string): string[] {
    const re = new RegExp(`<${tag}\\b([^>]*)>([\\s\\S]*?)<\\/${tag}>`, 'g')
    const out: string[] = []
    for (const m of xml.matchAll(re)) {
        const text = stripXmlTags(m[2]).trim()
        if (text) out.push(text)
    }
    return out
}

/**
 * 抽取带属性的块级元素（如 `<text:h outline-level="N">` 标题）。
 * 返回 { text, level } 列表；level 从 `outline-level` 属性取，缺省 1。
 */
export function extractBlocksWithLevel(
    xml: string,
    tag: string,
    levelAttr = 'outline-level',
): Array<{ text: string; level: number }> {
    const re = new RegExp(`<${tag}\\b([^>]*)>([\\s\\S]*?)<\\/${tag}>`, 'g')
    const out: Array<{ text: string; level: number }> = []
    for (const m of xml.matchAll(re)) {
        const text = stripXmlTags(m[2]).trim()
        if (!text) continue
        const levelMatch = new RegExp(`${levelAttr}="(\\d+)"`).exec(m[1])
        out.push({ text, level: levelMatch ? parseInt(levelMatch[1], 10) : 1 })
    }
    return out
}
