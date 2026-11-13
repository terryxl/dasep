/**
 * 受限 YAML 解析器（只服务 OpenAPI / Swagger 规范，不追求 YAML 全语法）。
 *
 * 为什么自己写：`tools/openapi-forge/` 必须零外部依赖（I10），而 `js-yaml` / `yaml`
 * 都是第三方包。规范文件用到的 YAML 子集很窄 —— 缩进映射、序列、标量、行内 `[] {}`、
 * 块标量、锚点别名、`<<` 合并键 —— 足以覆盖 Swagger/OpenAPI 的写法。
 *
 * 明确的**不支持**（遇到就报错，不静默给错结果）：
 *  - tab 缩进（YAML 规范禁止；混缩进会让层级全错，必须炸）
 *  - 多文档流（`---` 分隔的多份文档，只取第一份）
 *  - 复杂键（`? key` 语法）、标签（`!!str`）
 *
 * 与 `compile.ts` 的分工：这里只把文本变成 JS 对象；是不是合法 OpenAPI 由 compile 判。
 */

class YamlError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'YamlError'
  }
}

interface YLine {
  indent: number
  text: string
  /** 原始行号（1 起），报错用。 */
  no: number
}

interface Ctx {
  raw: string[]
  anchors: Map<string, unknown>
}

/** 去掉行尾注释（`#` 只在行首或空白后才是注释，且不能落在引号里）。 */
function stripComment(line: string): string {
  let quote: string | null = null
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (quote !== null) {
      if (quote === "'" && c === "'") {
        if (line[i + 1] === "'") {
          i++
          continue
        }
        quote = null
      } else if (quote === '"' && c === '\\') {
        i++
      } else if (quote === '"' && c === '"') {
        quote = null
      }
      continue
    }
    if (c === '"' || c === "'") {
      quote = c
      continue
    }
    if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i)
  }
  return line
}

function preprocess(text: string): { lines: YLine[]; raw: string[] } {
  const raw = text.replace(/^\ufeff/, '').split(/\r?\n/)
  const lines: YLine[] = []
  for (let i = 0; i < raw.length; i++) {
    const src = raw[i]
    if (/^[ ]*\t/.test(src)) throw new YamlError(`第 ${i + 1} 行用 tab 缩进：YAML 不允许，请改成空格`)
    const stripped = stripComment(src)
    const body = stripped.replace(/\s+$/, '')
    if (!body.trim()) continue
    const t = body.trim()
    if (t === '---' || t === '...') continue
    const indent = body.length - body.trimStart().length
    lines.push({ indent, text: t, no: i + 1 })
  }
  return { lines, raw }
}

/** 在顶层找 `key:` 的分隔冒号（跳过引号与行内集合里的冒号）。 */
function splitKey(text: string): { key: string; rest: string } | null {
  let quote: string | null = null
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quote !== null) {
      if (quote === "'" && c === "'") {
        if (text[i + 1] === "'") i++
        else quote = null
      } else if (quote === '"' && c === '\\') i++
      else if (quote === '"' && c === '"') quote = null
      continue
    }
    if (c === '"' || c === "'") {
      quote = c
      continue
    }
    if (c === '[' || c === '{') depth++
    else if (c === ']' || c === '}') depth--
    else if (c === ':' && depth === 0) {
      // `:` 后面必须是空白或行尾，否则是 URL 里的冒号（http://x）
      const next = text[i + 1]
      if (next !== undefined && next !== ' ') continue
      const keyRaw = text.slice(0, i).trim()
      const key = unquote(keyRaw)
      return { key, rest: text.slice(i + 1).trim() }
    }
  }
  return null
}

function unquote(s: string): string {
  const t = s.trim()
  if (t.length >= 2) {
    if (t[0] === "'" && t[t.length - 1] === "'") return t.slice(1, -1).replace(/''/g, "'")
    if (t[0] === '"' && t[t.length - 1] === '"') {
      try {
        return JSON.parse(t) as string
      } catch {
        return t.slice(1, -1)
      }
    }
  }
  return t
}

function isSeqItem(text: string): boolean {
  return text === '-' || text.startsWith('- ')
}

/** 行内集合 `[...]` / `{...}`（不支持跨行，规范文件里也不这么写）。 */
function parseFlow(src: string, ctx: Ctx): unknown {
  let i = 0

  const skip = (): void => {
    while (i < src.length && /\s/.test(src[i])) i++
  }

  const parseValue = (stopAtColon: boolean): unknown => {
    skip()
    if (src[i] === '[') return parseArray()
    if (src[i] === '{') return parseObject()
    if (src[i] === '"' || src[i] === "'") {
      const q = src[i]
      let out = ''
      i++
      while (i < src.length) {
        const c = src[i]
        if (q === "'" && c === "'") {
          if (src[i + 1] === "'") {
            out += "'"
            i += 2
            continue
          }
          i++
          return out
        }
        if (q === '"' && c === '\\') {
          out += src[i + 1] ?? ''
          i += 2
          continue
        }
        if (q === '"' && c === '"') {
          i++
          return out
        }
        out += c
        i++
      }
      throw new YamlError('行内集合里的引号没有闭合')
    }
    // 裸标量：吃到逗号 / 右括号 / （可选）冒号
    let out = ''
    while (i < src.length) {
      const c = src[i]
      if (c === ',' || c === ']' || c === '}') break
      if (stopAtColon && c === ':') break
      out += c
      i++
    }
    return scalarValue(out.trim(), ctx)
  }

  const parseArray = (): unknown[] => {
    i++ // [
    const arr: unknown[] = []
    while (i < src.length) {
      skip()
      if (src[i] === ']') {
        i++
        return arr
      }
      arr.push(parseValue(false))
      skip()
      if (src[i] === ',') i++
    }
    throw new YamlError('行内数组没有闭合（缺少 ]）')
  }

  const parseObject = (): Record<string, unknown> => {
    i++ // {
    const obj: Record<string, unknown> = {}
    while (i < src.length) {
      skip()
      if (src[i] === '}') {
        i++
        return obj
      }
      const key = String(parseValue(true)).trim()
      skip()
      if (src[i] !== ':') throw new YamlError(`行内对象里键 "${key}" 后面缺少冒号`)
      i++
      obj[key] = parseValue(false)
      skip()
      if (src[i] === ',') i++
    }
    throw new YamlError('行内对象没有闭合（缺少 }）')
  }

  const value = parseValue(false)
  skip()
  if (i < src.length) throw new YamlError(`行内集合后面还有多余内容：${src.slice(i)}`)
  return value
}

/** 标量转换：null / 布尔 / 数字 / 字符串。字符串一律原样，不改写。 */
function scalarValue(s: string, ctx: Ctx): unknown {
  const t = s.trim()
  if (t === '') return null
  if (t.startsWith('&')) {
    // 锚点：`&name value`
    const m = /^&([A-Za-z0-9_-]+)\s*(.*)$/.exec(t)
    if (m) {
      const v = m[2] ? scalarValue(m[2], ctx) : null
      ctx.anchors.set(m[1], v)
      return v
    }
  }
  if (t.startsWith('*')) {
    const name = t.slice(1).trim()
    if (!ctx.anchors.has(name)) throw new YamlError(`引用了未定义的锚点 *${name}`)
    return ctx.anchors.get(name)
  }
  if (t.startsWith('[') || t.startsWith('{')) return parseFlow(t, ctx)
  if (t.length >= 2 && ((t[0] === "'" && t.endsWith("'")) || (t[0] === '"' && t.endsWith('"')))) {
    return unquote(t)
  }
  if (t === '~' || /^null$/i.test(t)) return null
  if (/^true$/i.test(t)) return true
  if (/^false$/i.test(t)) return false
  if (/^[-+]?(0|[1-9][0-9]*)$/.test(t)) {
    const n = Number(t)
    if (Number.isSafeInteger(n)) return n
  }
  if (/^[-+]?(0|[1-9][0-9]*)\.[0-9]+$/.test(t) || /^[-+]?[0-9]*\.?[0-9]+[eE][-+]?[0-9]+$/.test(t)) {
    const n = Number(t)
    if (Number.isFinite(n)) return n
  }
  return t
}

const BLOCK_RE = /^[|>][-+]?$/

/** 块标量：从原始行里收，按父缩进判断范围。返回 [值, 消耗到的结构化行号]. */
function parseBlockScalar(
  ctx: Ctx,
  style: string,
  startNo: number,
  parentIndent: number,
): { value: string; lastRawLine: number } {
  const rawLines: string[] = []
  let no = startNo
  for (let i = startNo; i < ctx.raw.length; i++) {
    const line = ctx.raw[i]
    no = i + 1
    if (line.trim() === '') {
      rawLines.push('')
      continue
    }
    const indent = line.length - line.trimStart().length
    if (indent <= parentIndent) {
      no = i // 这一行不属于块，退回
      break
    }
    rawLines.push(line.slice(Math.min(indent, parentIndent + 2)))
  }
  while (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop()

  const fold = style.startsWith('>')
  const text = fold
    ? rawLines.map((l) => l.trim()).filter((l, idx) => l !== '' || idx > 0).join(' ').replace(/ +/g, ' ')
    : rawLines.join('\n')
  const keep = style.endsWith('-')
  return { value: keep ? text.replace(/\n+$/, '') : `${text.replace(/\n+$/, '')}\n`, lastRawLine: no }
}

function parseMap(lines: YLine[], start: number, indent: number, ctx: Ctx): [Record<string, unknown>, number] {
  const obj: Record<string, unknown> = {}
  let i = start
  while (i < lines.length) {
    const ln = lines[i]
    if (ln.indent < indent) break
    if (ln.indent > indent) throw new YamlError(`第 ${ln.no} 行缩进比同级深：无法确定层级`)
    if (isSeqItem(ln.text)) break

    const pair = splitKey(ln.text)
    if (pair === null) throw new YamlError(`第 ${ln.no} 行不是 "键: 值" 形式：${ln.text}`)
    let { key, rest } = pair
    i++

    // 锚点声明：`key: &name` + 后续块，或 `key: &name 值`
    let anchor: string | null = null
    const anchorMatch = /^&([A-Za-z0-9_-]+)(?:\s+(.*))?$/.exec(rest)
    if (anchorMatch) {
      anchor = anchorMatch[1]
      rest = (anchorMatch[2] ?? '').trim()
    }

    let value: unknown
    if (rest === '') {
      if (i < lines.length && lines[i].indent > indent) {
        const [v, next] = parseNode(lines, i, lines[i].indent, ctx)
        value = v
        i = next
      } else if (i < lines.length && lines[i].indent === indent && isSeqItem(lines[i].text)) {
        const [v, next] = parseSeq(lines, i, indent, ctx)
        value = v
        i = next
      } else {
        value = null
      }
    } else if (BLOCK_RE.test(rest)) {
      const bs = parseBlockScalar(ctx, rest, ln.no, indent)
      value = bs.value
      while (i < lines.length && lines[i].no <= bs.lastRawLine) i++
    } else {
      value = scalarValue(rest, ctx)
    }

    if (anchor !== null) ctx.anchors.set(anchor, value)

    if (key === '<<') {
      // 合并键：对象或对象数组
      const sources = Array.isArray(value) ? value : [value]
      for (const src of sources) {
        if (src && typeof src === 'object' && !Array.isArray(src)) {
          for (const [k, v] of Object.entries(src as Record<string, unknown>)) {
            // 已有键优先（YAML 合并语义：本体的键覆盖锚点来的键）
            if (!(k in obj)) obj[k] = v
          }
        } else if (src !== null && src !== undefined) {
          throw new YamlError(`第 ${ln.no} 行的 << 合并目标不是对象`)
        }
      }
      continue
    }

    obj[key] = value
  }
  return [obj, i]
}

function parseSeq(lines: YLine[], start: number, indent: number, ctx: Ctx): [unknown[], number] {
  const arr: unknown[] = []
  let i = start
  while (i < lines.length) {
    const ln = lines[i]
    if (ln.indent !== indent || !isSeqItem(ln.text)) break
    const rest = ln.text === '-' ? '' : ln.text.slice(1).trim()
    i++

    let anchor: string | null = null
    let body = rest
    const anchorMatch = /^&([A-Za-z0-9_-]+)(?:\s+(.*))?$/.exec(body)
    if (anchorMatch) {
      anchor = anchorMatch[1]
      body = (anchorMatch[2] ?? '').trim()
    }

    if (body === '') {
      if (i < lines.length && lines[i].indent > indent) {
        const [v, next] = parseNode(lines, i, lines[i].indent, ctx)
        arr.push(v)
        i = next
      } else if (i < lines.length && lines[i].indent === indent && isSeqItem(lines[i].text)) {
        // 嵌套序列（少见但合法）
        const [v, next] = parseSeq(lines, i, indent, ctx)
        arr.push(v)
        i = next
      } else {
        arr.push(null)
      }
      continue
    }

    if (BLOCK_RE.test(body)) {
      const bs = parseBlockScalar(ctx, body, ln.no, indent)
      arr.push(bs.value)
      while (i < lines.length && lines[i].no <= bs.lastRawLine) i++
      continue
    }

    // `- key: value`：把这一行当成更深一级的映射首行来解析，后续同级的键会跟着进来
    const inlineMap = !body.startsWith('[') && !body.startsWith('{') && splitKey(body) !== null
    if (inlineMap) {
      lines[i - 1] = { indent: indent + 2, text: body, no: ln.no }
      const [v, next] = parseMap(lines, i - 1, indent + 2, ctx)
      arr.push(v)
      i = next
      if (anchor !== null) ctx.anchors.set(anchor, v)
      continue
    }

    const v = scalarValue(body, ctx)
    arr.push(v)
    if (anchor !== null) ctx.anchors.set(anchor, v)
  }
  return [arr, i]
}

function parseNode(lines: YLine[], start: number, indent: number, ctx: Ctx): [unknown, number] {
  return isSeqItem(lines[start].text) ? parseSeq(lines, start, indent, ctx) : parseMap(lines, start, indent, ctx)
}

/** 解析 YAML 文本 → JS 值（失败抛 YamlError，带行号）。 */
export function parseYaml(text: string): unknown {
  if (!text.trim()) throw new YamlError('空文本')
  const { lines, raw } = preprocess(text)
  if (lines.length === 0) throw new YamlError('没有可解析的内容（全是注释 / 空行）')
  const ctx: Ctx = { raw, anchors: new Map() }
  const [value, next] = parseNode(lines, 0, lines[0].indent, ctx)
  if (next < lines.length) {
    throw new YamlError(`第 ${lines[next].no} 行无法归入任何层级（缩进不一致或多文档）`)
  }
  return value
}

/** 供上层统一报错：把 YamlError 的描述带行号透出去，不做二次包装。 */
export function yamlErrorMessage(error: unknown): string {
  if (error instanceof YamlError) return error.message
  return error instanceof Error ? error.message : String(error)
}
