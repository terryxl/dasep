/**
 * 文本归一化与近似比较（纯函数，零依赖）。
 *
 * 用途：凡是「用户随手打的字」要与「系统里的词表/名字」对齐的场合——
 * 工单判定里判断寒暄、问询答复里解析候选人名与跳过词、去重时判断是否同一句话。
 *
 * 归一化只用于**判定**：原文必须另行保存。人的措辞是审计证据，不能被归一化改写。
 */

/**
 * emoji 与符号装饰：表情（含肤色修饰符）、杂项符号、箭头符号、变体选择符、ZWJ、键帽。
 *
 * 范围取两处来源的**并集**：宽一点只会多去掉几个纯装饰字符，窄一点会让「不用了👌」
 * 匹配不上跳过词表 —— 那种失败的代价是「事情原地踏步」，比多去一个符号严重得多。
 */
const EMOJI_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE00}-\u{FE0F}\u{200D}\u{20E3}]/gu

/** 判定用的标点表（中英文常见标点 + 编程符号）。只去这些，不动字母数字与汉字。 */
const PUNCTUATION_RE = /[，。！？、；：""''（）【】《》,.!?;:'"()[\]{}<>~`|\\/+=*&^%$#@_-]/g

/**
 * 去掉 emoji。
 *
 * 单独导出：有些场景要保留标点（比如给人看的摘要），只需要剥表情。
 */
export function stripEmoji(text: string): string {
    return text.replace(EMOJI_RE, '')
}

/**
 * 全角转半角（含全角空格）。
 *
 * 中文输入法下「１」「Ａ」「！」很常见；不转换的话「１」认不出是序号 1，
 * 「不用了！」与「不用了」会变成两个不同的词。
 */
export function toHalfWidth(text: string): string {
    let out = ''
    for (const ch of text) {
        const code = ch.codePointAt(0) ?? 0
        if (code === 0x3000) out += ' '
        else if (code >= 0xff01 && code <= 0xff5e) out += String.fromCodePoint(code - 0xfee0)
        else out += ch
    }
    return out
}

/**
 * 判定用归一化：全角转半角 → 去 emoji → 小写 → 去空白 → 去标点。
 *
 * 例：`「收到，谢谢👌」` → `收到谢谢`；`「１」` → `1`。
 *
 * ⚠️ 不要用它做展示或存储 —— 空格与标点被抹平后不可逆。
 */
export function normalizeForMatch(text: string): string {
    return toHalfWidth(text)
        .replace(EMOJI_RE, '')
        .toLowerCase()
        .replace(/[\s\u3000]+/g, '')
        .replace(PUNCTUATION_RE, '')
}

/**
 * 字符二元组集合。中文没有空格，按词切分需要词典；bigram 是最稳的近似。
 *
 * 单字文本返回自身，空文本返回空集合。
 */
export function charBigrams(text: string): Set<string> {
    const chars = [...text]
    if (chars.length === 0) return new Set()
    if (chars.length === 1) return new Set(chars)
    const out = new Set<string>()
    for (let i = 0; i < chars.length - 1; i += 1) out.add(chars[i]! + chars[i + 1]!)
    return out
}

/**
 * 两段文本的 Dice 相似度（0~1）。入参**先归一化**再比较。
 *
 * 完全无关 ≈ 0，同一句话 ≈ 1。用于「这条消息是不是已经建过单的那件事」这类判定，
 * 不做语义理解，只挡字面重复。
 */
export function bigramSimilarity(a: string, b: string): number {
    const left = charBigrams(normalizeForMatch(a))
    const right = charBigrams(normalizeForMatch(b))
    if (left.size === 0 || right.size === 0) return 0
    let shared = 0
    for (const token of left) if (right.has(token)) shared += 1
    return (2 * shared) / (left.size + right.size)
}
