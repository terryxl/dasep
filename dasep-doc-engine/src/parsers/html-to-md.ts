/**
 * HTML → Markdown 转换（cheerio 实现，零运行时副作用的纯转换）。
 *
 * 供 html/xml 解析与 docx（mammoth 输出的 html）复用：保留标题层级、列表、代码块、
 * 引用、表格结构，输出可被结构感知切片识别的 markdown 中间态。
 */

import * as cheerio from 'cheerio'

export function htmlToMarkdown(html: string): string {
    const $ = cheerio.load(html)
    $('script,style,link,meta,noscript,svg').remove()

    const out: string[] = []

    const walk = (el: unknown): void => {
        const tag = ((el as { tagName?: string }).tagName ?? '').toLowerCase()
        const text = (): string => $(el as any).text().replace(/\s+/g, ' ').trim()

        if (/^h[1-6]$/.test(tag)) {
            const t = text()
            if (t) out.push(`${'#'.repeat(Number(tag[1]))} ${t}`)
            return
        }
        if (tag === 'p' || tag === 'div') {
            const t = text()
            if (t) out.push(t)
            return
        }
        if (tag === 'li') {
            const t = text()
            if (t) out.push(`- ${t}`)
            return
        }
        if (tag === 'pre') {
            const t = $(el as any).text().trim()
            if (t) out.push('```\n' + t + '\n```')
            return
        }
        if (tag === 'blockquote') {
            const t = text()
            if (t) out.push(`> ${t}`)
            return
        }
        if (tag === 'table') {
            $(el as any).find('tr').each((_, tr) => {
                const cells = $(tr)
                    .find('td,th')
                    .map((__, c) => $(c as any).text().replace(/\s+/g, ' ').trim())
                    .get()
                if (cells.length) out.push(`| ${cells.join(' | ')} |`)
            })
            return
        }
        for (const child of $(el as any).children().get()) walk(child)
    }

    const body = $('body').get(0)
    if (body) {
        for (const child of $(body).children().get()) walk(child)
    } else {
        // 无 body（片段）：直接遍历根级元素
        for (const child of $('html').children().get()) walk(child)
    }
    return out.join('\n\n')
}
