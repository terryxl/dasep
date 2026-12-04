/**
 * 「# 历史任务」弹层该不该弹的纯判定（零依赖、可被 node --test 直测）。
 *
 * 背景（2026-12-03）：选中一枚历史任务后，受控 textarea 会紧跟着触发 onChange / onSelect
 * 重新算触发符。已插入的标签形如 `#任务「H5单页网站架构文档」·管家→管家`（末尾带一个空格），
 * 而查询正则为了让「#H5 静态」能搜，允许 query 里带空格 —— 于是这枚标签会被重新认成
 * 「正在输入 #」，弹层自己弹回来，还把整段标签当 query 去加载（截图「正在加载历史任务…」）。
 * 所以：已登记的标签（完整 / 后面又接了正文）一律不再触发弹层；但「标签的前缀」不算，
 * 否则刚敲下的单个 # 就被吞了。
 */
export interface HashToken {
    start: number
    end: number
    query: string
}

/** 光标前最后一个「行首 / 空白 / 全角括号后」的 # 到光标；query 允许带空格。 */
export function hashTokenAt(text: string, caret: number): HashToken | null {
    const upto = text.slice(0, caret)
    const m = /(^|[\s（(])#([^#]*)$/.exec(upto)
    if (m === null) return null
    const query = m[2] ?? ''
    return { start: caret - query.length - 1, end: caret, query }
}

/**
 * frag（从 # 到光标）是否已经是一枚**完整的**已登记标签（可带尾空格、后面还能接正文）。
 * ★ 只认「完整标签」，**不能**反过来判 `t.startsWith(frag)`：所有标签都以 `#` 开头，
 *   那样连用户刚敲下的单个 `#`（以及 `#任`、`#任务「` 等任意前缀）都会被当成已选中，
 *   弹层永远弹不出来（2026-12-03 二次回归）。
 */
export function isTaskRefTagFragment(frag: string, tokens: readonly string[]): boolean {
    const trimmed = frag.replace(/\s+$/, '')
    if (trimmed === '') return false
    return tokens.some((t) => t !== '' && (trimmed === t || trimmed.startsWith(t)))
}

/** 综合判定：该弹返回 token，否则 null。tokens = 当前已登记的全部标签文本。 */
export function shouldOpenTaskRefMenu(text: string, caret: number, tokens: readonly string[]): HashToken | null {
    const token = hashTokenAt(text, caret)
    if (token === null) return null
    if (isTaskRefTagFragment(text.slice(token.start, token.end), tokens)) return null
    return token
}
