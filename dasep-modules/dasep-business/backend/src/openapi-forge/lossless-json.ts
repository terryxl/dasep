/**
 * 无损 JSON（只针对「超过 2^53 的整数」这一种失真）。
 *
 * ## 为什么必须有这一层
 *
 * 真实业务系统的行 id 常见 19 位（如永逊MES `2123379708786774016`），
 * 超过 `Number.MAX_SAFE_INTEGER = 9007199254740991`。`JSON.parse` 把它变成
 * `2123379708786774000`（末几位被舍入）—— **回写 String() 也救不回来**，
 * 精度在 parse 那一刻已经丢了。实测后果：引用「公司A」后删除返回
 * `row_not_found`，因为传给上游的 id 根本不是那一行。
 *
 * ## 口径（双向）
 *
 * - **入（解析上游响应 / 契约文件）**：整数位 ≥ {@link BIG_INT_DIGITS} 位且无小数点 / 指数、
 *   且不以 0 开头的整数，**保留为字符串**（值精确）。其余数字仍是 number。
 *   副作用：同一条记录里 id 是 `"2123…"`（带引号）—— 这正是想要的，
 *   前端 / 模型 / MCP 客户端看到的都是精确值。
 * - **出（拼请求 body）**：`stringifyJsonLossless` 把「纯数字、16–20 位」的字符串
 *   还原成**裸数字字面量**，否则上游 `Long deleteId` 收到 `"2123…"` 会类型不符。
 *   为了不误伤真字符串，加两道闸：
 *   1. 键名必须像 id（`id` / `*Id` / `*_id` / `*IDs` / `pk` / `key`）；
 *   2. 位宽必须在 16–20 之间（≤ u64 上限，避免把 21 位以上的编码串当数字）。
 *   不满足两条的字符串**原样带引号**。
 *
 * ## 刻意不做的事
 *
 * - 不改 `JSON.parse` 的全局行为（不 monkey-patch）：只有显式调用本模块的边界才无损，
 *   这样影响面可枚举、可测试。
 * - 不引入 `json-bigint` 依赖：它会把所有数字包成 BigInt 对象，`JSON.stringify` 直接抛错，
 *   且大批调用点要逐个改序列化；本项目要的只是「id 别失真」。
 */

/** 整数位达到这个长度才**需要精确比较**（JS 安全整数上限是 16 位 `9007199254740991`）。 */
export const BIG_INT_DIGITS = 16

/** u64 十进制位数上限：请求体只在这以内才考虑「字符串 → 裸数字」。 */
export const BIG_INT_MAX_DIGITS = 20

/** `Number.MAX_SAFE_INTEGER` 的十进制写法（同长度可直接按字典序比较）。 */
const MAX_SAFE_DIGITS = '9007199254740991'

/** 键名像 id 的判定（出站还原的第二道闸）。 */
const ID_LIKE_KEY = /^(?:id|ids|pk|key|.*_id|.*Id|.*IDs|.*_ids)$/

export interface LosslessParseOptions {
  /** 覆盖默认位宽阈值（测试用）。 */
  minDigits?: number
}

/**
 * 解析 JSON，并把超长整数原样保留成字符串。
 *
 * 非法 JSON → 抛 `SyntaxError`（与 `JSON.parse` 一致），不静默返回 undefined。
 */
export function parseJsonLossless(text: string, opts: LosslessParseOptions = {}): unknown {
  return JSON.parse(quoteBigIntLiterals(text, opts.minDigits ?? BIG_INT_DIGITS))
}

/** `parseJsonLossless` 的容错版：解析失败返回 undefined（调用方自己决定怎么报错）。 */
export function tryParseJsonLossless(text: string, opts: LosslessParseOptions = {}): unknown {
  try {
    return parseJsonLossless(text, opts)
  } catch {
    return undefined
  }
}

/**
 * 把 JSON 文本里的「超长整数字面量」改写成带引号的字符串。
 *
 * 逐字符扫描而不是正则替换，是为了不碰字符串内部（`"order":"2123379708786774016"` 本来就带引号，
 * 也不能被二次包裹）。转义用 `\\uXXXX` 的反斜杠计数判定，`"a\\"`、`"a\\\\"` 都能正确识别。
 */
function quoteBigIntLiterals(text: string, minDigits: number): string {
  const minLen = Math.max(1, Math.trunc(minDigits))
  let out = ''
  let i = 0
  let inString = false
  while (i < text.length) {
    const ch = text[i] as string
    if (inString) {
      out += ch
      if (ch === '\\') {
        // 转义：连同下一个字符一起原样复制，避免 `\"` 被误判为字符串结束
        const next = text[i + 1]
        if (next !== undefined) {
          out += next
          i += 2
          continue
        }
      } else if (ch === '"') {
        inString = false
      }
      i += 1
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      i += 1
      continue
    }
    // 数字字面量起点：`-` 或数字，且前一个非空字符不是标识符 / 数字的一部分
    const startsNumber =
      (ch === '-' || (ch >= '0' && ch <= '9')) && !isNumberTail(text, i)
    if (!startsNumber) {
      out += ch
      i += 1
      continue
    }
    const token = readNumberToken(text, i)
    out += maybeQuote(token, minLen)
    i += token.length
  }
  return out
}

/** 前一个有效字符是否让当前位置成为「数字的续接」（如 `1e` 后的 `+` 不单独成数）。 */
function isNumberTail(text: string, index: number): boolean {
  for (let k = index - 1; k >= 0; k -= 1) {
    const c = text[k] as string
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') continue
    return (c >= '0' && c <= '9') || c === '.' || c === '-' || c === '+' || c === 'e' || c === 'E'
  }
  return false
}

/** 按 JSON number 文法读一个完整 token（`-?int(.frac)?(e[±]int)?`）。 */
function readNumberToken(text: string, start: number): string {
  let i = start
  if (text[i] === '-') i += 1
  while (i < text.length && text[i] !== undefined && text[i]! >= '0' && text[i]! <= '9') i += 1
  if (text[i] === '.') {
    i += 1
    while (i < text.length && text[i] !== undefined && text[i]! >= '0' && text[i]! <= '9') i += 1
  }
  if (text[i] === 'e' || text[i] === 'E') {
    i += 1
    if (text[i] === '+' || text[i] === '-') i += 1
    while (i < text.length && text[i] !== undefined && text[i]! >= '0' && text[i]! <= '9') i += 1
  }
  return text.slice(start, i)
}

/** 纯整数、超出安全整数范围、无前导零 → 加引号保真；否则原样（含小数 / 指数 / 短数字）。 */
function maybeQuote(token: string, minLen: number): string {
  const negative = token.startsWith('-')
  const digits = negative ? token.slice(1) : token
  if (!/^[0-9]+$/.test(digits)) return token
  if (digits.length < minLen) return token
  if (digits.length > 1 && digits.startsWith('0')) return token
  // 同长度按字典序比较即可（都是纯数字串）；未超安全整数就不动它
  if (digits.length === MAX_SAFE_DIGITS.length && digits <= MAX_SAFE_DIGITS) return token
  return `"${token}"`
}

export interface LosslessStringifyOptions {
  /** `false` 时一律不做「字符串 → 数字」还原（默认 true，即按上面的两道闸处理）。 */
  restoreIds?: boolean
  /** 缩进空格数（便于给人 / 模型看）。0 / 省略 = 紧凑单行。 */
  indent?: number
}

/**
 * 序列化 JSON，并把「像 id 的大整数字符串」还原成裸数字字面量。
 *
 * 与 `JSON.stringify` 行为对齐：undefined / 函数在对象里被丢弃、在数组里变 `null`，
 * `toJSON()`（Date 等）照常生效；循环引用抛 `TypeError`。
 */
export function stringifyJsonLossless(value: unknown, opts: LosslessStringifyOptions = {}): string {
  const restore = opts.restoreIds !== false
  const indent = Math.max(0, Math.trunc(opts.indent ?? 0))
  const seen = new Set<object>()
  return write(value, '', restore, seen, indent, 0)
}

function write(
  value: unknown,
  key: string,
  restore: boolean,
  seen: Set<object>,
  indent: number,
  depth: number,
): string {
  if (value === null) return 'null'
  const t = typeof value
  if (t === 'string') {
    const s = value as string
    if (restore && ID_LIKE_KEY.test(key) && isBigIntLike(s)) return s
    return JSON.stringify(s)
  }
  if (t === 'number') {
    const n = value as number
    return Number.isFinite(n) ? String(n) : 'null'
  }
  if (t === 'boolean') return value === true ? 'true' : 'false'
  if (typeof value === 'bigint') return value.toString()
  if (t !== 'object') return 'null'
  const obj = value as object
  if (seen.has(obj)) throw new TypeError('Converting circular structure to JSON')
  seen.add(obj)
  try {
    const toJSON = (obj as { toJSON?: () => unknown }).toJSON
    if (typeof toJSON === 'function') return write(toJSON.call(obj), key, restore, seen, indent, depth)
    const pad = indent > 0 ? `${'\n'}${' '.repeat(indent * (depth + 1))}` : ''
    const closePad = indent > 0 ? `\n${' '.repeat(indent * depth)}` : ''
    const sep = indent > 0 ? ',' : ','
    if (Array.isArray(obj)) {
      if (obj.length === 0) return '[]'
      const parts = obj.map((item) => write(item, '', restore, seen, indent, depth + 1))
      return `[${pad}${parts.join(sep + pad)}${closePad}]`
    }
    const parts: string[] = []
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (v === undefined || typeof v === 'function') continue
      parts.push(`${JSON.stringify(k)}:${indent > 0 ? ' ' : ''}${write(v, k, restore, seen, indent, depth + 1)}`)
    }
    if (parts.length === 0) return '{}'
    return `{${pad}${parts.join(sep + pad)}${closePad}}`
  } finally {
    seen.delete(obj)
  }
}

/** 纯数字、超出安全整数范围、16–20 位、无前导零 → 视为「来源是被保真化的大整数」。 */
function isBigIntLike(s: string): boolean {
  const negative = s.startsWith('-')
  const digits = negative ? s.slice(1) : s
  if (!/^[0-9]+$/.test(digits)) return false
  if (digits.length < BIG_INT_DIGITS || digits.length > BIG_INT_MAX_DIGITS) return false
  if (digits.length > 1 && digits.startsWith('0')) return false
  if (digits.length === MAX_SAFE_DIGITS.length && digits <= MAX_SAFE_DIGITS) return false
  return true
}
