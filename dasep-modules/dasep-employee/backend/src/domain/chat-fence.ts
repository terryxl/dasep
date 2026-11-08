/**
 * 群聊回复里的空代码围栏清洗（纯函数，零 runtime 依赖）。
 *
 * 2026-11-08 实报「群里多了一个空代码块」：真机消息原文是
 * `用户询问"小丽在不在"…直接回复即可。\n\n\n```` —— 模型在末尾多吐了一个孤立的
 * Markdown 围栏。前端 MarkdownText 的块解析器会把它开成一个内容为空的 code 块，
 * 渲染出「code / 行号 1 / 复制」的空卡片。另有 ` ```\n\n``` ` 这种纯空围栏。
 *
 * 这里只处理**无语言标记**的围栏（` ``` `），且只删两类：
 *   ① 没有配对闭合的孤立围栏（只丢这一行，后面的正文必须保留，否则会被吞成代码块）；
 *   ② 成对但内容全是空白的围栏（整块丢）。
 * 带语言标记（` ```ts `）或块内有正文的代码块原样保留 —— 真代码不能误删。
 *
 * 调用口径：只对 `senderKind === 'employee'` 的自然语言回复清洗（chat-store 落库前
 * 单点执行 + Lead 意图回发前判空），真人消息与系统回执不动（用户可能真贴了代码块）。
 * 渲染层另有防御（blockParser 跳过空 code 块），覆盖历史脏数据。
 */

const PLAIN_FENCE_RE = /^```\s*$/
const TAGGED_FENCE_RE = /^```\w+/

export function stripEmptyCodeFences(text: string): string {
    if (!text.includes('```')) return text
    const lines = text.split('\n')
    const out: string[] = []
    let i = 0
    // 带语言标记的代码块（```ts ... ```）：它的闭合行也是裸 ``` ，不能被当成孤立围栏删掉。
    let inTaggedFence = false
    while (i < lines.length) {
        const t = lines[i]!.trim()
        if (inTaggedFence) {
            out.push(lines[i]!)
            if (PLAIN_FENCE_RE.test(t)) inTaggedFence = false
            i++
            continue
        }
        if (TAGGED_FENCE_RE.test(t)) {
            out.push(lines[i]!)
            inTaggedFence = true
            i++
            continue
        }
        if (!PLAIN_FENCE_RE.test(t)) {
            out.push(lines[i]!)
            i++
            continue
        }
        // 裸 ``` ：找下一个裸 ``` 作闭合；中途遇到带语言围栏 = 结构复杂，放弃处理、原样保留。
        let j = i + 1
        let complex = false
        while (j < lines.length && !PLAIN_FENCE_RE.test(lines[j]!.trim())) {
            if (TAGGED_FENCE_RE.test(lines[j]!.trim())) { complex = true; break }
            j++
        }
        if (complex) {
            out.push(lines[i]!)
            i++
            continue
        }
        if (j >= lines.length) {
            i++ // ① 孤立未闭合围栏：丢这一行
            continue
        }
        const body = lines.slice(i + 1, j)
        if (body.every((l) => l.trim() === '')) {
            i = j + 1 // ② 空围栏：整块丢
            continue
        }
        for (let k = i; k <= j; k++) out.push(lines[k]!)
        i = j + 1
    }
    return out.join('\n').trimEnd()
}
