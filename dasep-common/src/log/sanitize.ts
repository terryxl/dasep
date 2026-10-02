/**
 * 错误上报 / UI 上抛前的脱敏（纯函数，dasep-common，零依赖）。
 *
 * 原则：**明文密钥等敏感量绝不出本机 / 绝不上 UI**。上报 / 上抛前必经本模块过滤。
 * 过滤目标（按出现频率与泄露后果排序）：
 *  - Bearer token、JWT（`eyJ...`）；
 *  - 64 位十六进制（requestMacKey / DEK / 模型明文 Key 的同形量）；
 *  - request MAC 签名头（`x-dasep-signature` 等 hex 值）；
 *  - 敏感绝对路径（Windows 盘符 / POSIX 主目录，可能含用户名）；
 *  - 邮箱 / 手机号（脱敏中间位）。
 */

/** 覆盖敏感绝对路径：Windows 盘符与常见 POSIX 主目录。 */
const PATH_PATTERNS: Array<[RegExp, string]> = [
    [/([A-Za-z]:\\[^"'`\s]+|[A-Za-z]:\/[^"'`\s]+)/g, '$1 → [PATH_REDACTED]'],
    [/(\/(Users|home|var|tmp)\/[^"'`\s]+)/g, '$1 → [PATH_REDACTED]'],
]

const HEX64 = /\b[0-9a-fA-F]{64}\b/g
const JWT = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]+/g
const SIG_VALUE = /\b(x-dasep-signature|x-dasep-ts|x-dasep-sign-alg)\s*[:=]\s*[0-9a-fA-F]+\b/gi
const EMAIL = /\b([A-Za-z0-9._%+-]{1,3})[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g
const PHONE = /\b(\+?\d{1,3}[ -]?)(\d{3})[ -]?(\d{4})[ -]?(\d{3,4})\b/g

/** 单段文本脱敏（替换为 `[REDACTED]` 占位，保留可读骨架）。 */
export function sanitizeErrorText(text: string): string {
    if (!text) return text
    let out = text
        .replace(HEX64, '[REDACTED_HEX]')
        // BEARER 先于 JWT：先剥 'Bearer <token>'（JWT 是 token 常见形态），避免 BEARER 正则吞掉占位
        .replace(BEARER, 'Bearer [REDACTED]')
        .replace(JWT, '[REDACTED_TOKEN]')
        .replace(SIG_VALUE, (m, key) => `${key}: [REDACTED]`)
    // 路径：替换为主目录/盘符提示，保留后方片段（尽量保住错误定位信息）
    for (const [re, repl] of PATH_PATTERNS) out = out.replace(re, repl)
    out = out.replace(EMAIL, (_, pre, domain) => `${pre}***@${domain}`)
    out = out.replace(PHONE, (_, cc, mid) => `${cc}${mid}***`)
    return out
}

/** 结构化字段脱敏：只保留基本类型，递归裁剪数组 / 对象，剥掉疑似敏感 key 的值。 */
const SENSITIVE_KEYS = /^(token|access[_-]?token|refresh[_-]?token|dek|key|api[_-]?key|mac[_-]?key|secret|password|authorization|signature)$/i
const MAX_STRING = 200
const MAX_DEPTH = 3

/** 脱敏并裁剪单个值（可递归）。 */
export function sanitizeValue(value: unknown, depth = 0): unknown {
    if (value === null || value === undefined) return value
    const t = typeof value
    if (t === 'string') {
        const s = value as string
        return s.length > MAX_STRING ? `${sanitizeErrorText(s.slice(0, MAX_STRING))}…[TRUNC]` : sanitizeErrorText(s)
    }
    if (t === 'number' || t === 'boolean') return value
    if (Array.isArray(value)) {
        if (depth >= MAX_DEPTH) return '[ARRAY]'
        return value.slice(0, 20).map(v => sanitizeValue(v, depth + 1))
    }
    if (t === 'object') {
        if (depth >= MAX_DEPTH) return '[OBJECT]'
        const obj = value as Record<string, unknown>
        const out: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(obj)) {
            out[k] = SENSITIVE_KEYS.test(k) ? '[REDACTED_KEY]' : sanitizeValue(v, depth + 1)
        }
        return out
    }
    return String(value)
}

/** 结构化字段整体脱敏（字段个数超限截断）。 */
export function sanitizeFields(fields?: Record<string, unknown>): Record<string, unknown> | undefined {
    if (!fields || typeof fields !== 'object') return undefined
    const out: Record<string, unknown> = {}
    const entries = Object.entries(fields).slice(0, 30)
    for (const [k, v] of entries) out[k] = SENSITIVE_KEYS.test(k) ? '[REDACTED_KEY]' : sanitizeValue(v)
    return out
}

/** 堆栈脱敏 + 截断（保留前 N 行，行数超限截断）。 */
export function sanitizeStack(stack: string | undefined, maxLines = 8): string | undefined {
    if (!stack) return undefined
    const lines = stack.split('\n').slice(0, maxLines)
    return lines.map(sanitizeErrorText).join('\n')
}
