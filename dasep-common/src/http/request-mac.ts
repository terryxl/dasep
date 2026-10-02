/**
 * 请求摘要（request MAC）——控制面 API 的防篡改与防重放。
 *
 * 口径见 `docs/dasep/dasep-api.zh.md` §2（请求签名）。
 *
 * ## 为什么控制面 API 需要它
 *
 * `serviceToken` 是**长期**凭据（登录后下发，存内存）。单靠 Bearer 头，
 * 一旦它从日志/抓包/代理里泄露，攻击者可以**任意**时间、**任意**商户发起请求。
 * 请求摘要把「这个请求确实由持有该令牌的客户端、在该时刻、为该动作生成的」变成可验证的事实。
 *
 * 它**不是**传输加密（那由 TLS 负责），而是给云端一个判定依据：
 * 令牌泄露 ≠ 能伪造请求。
 *
 * ## 摘要输入
 *
 * `merchantId | departmentId | userId | timestamp | method | path | bodySha256`
 *
 * - **前三项**：身份与范围。缺一则无法防「同令牌下冒用他人/越商户」。
 * - **`timestamp`**：窗口内才有效，是防重放的关键。
 * - **`method` + `path`**：防「把创建租户的请求原样改成删除租户」。
 * - **`bodySha256`**：防「同路径换 body」（改金额、改维度、改 Key）。
 *
 * 用**哈希 body** 而非 body 本身：body 可能很大，签名串必须短且定长。
 * 用 HMAC-SHA256 而非裸 SHA：裸哈希可被彩虹表/碰撞构造。
 *
 * ## 不覆盖向量 / 遥测接口
 *
 * - **向量接口**的 body 是**大批量向量**（数百 KB ~ 数十 MB）。为它算 SHA-256
 *   是纯浪费：这些数据本身不是机密（要过 TLS），真正要防的越权由
 *   `merchantId` / `departmentId` 的服务端隔离承担。
 * - **遥测上报**（`/telemetry/`）**安全级别低**（链路元数据，无对话正文、无可篡改的
 *   业务动作），且上报频次高、body 可能较大，不值得算摘要。
 * 故 {@link EXEMPT_API_PARTS} 列出免签路径。豁免的是**摘要**不是**鉴权**——
 * 这些请求照样带 Bearer 头与 scope 头。
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto'

/**
 * 免签路径段。
 *
 * ⚠️ 加进这个列表 = 放弃该路径的防重放。**加之前先问：这个 body 值得哈希吗？**
 * 判断标准是「body 大到哈希开销不可接受」或「body 不承载可篡改的动作 / 安全级别低」。
 * 当前免签：`/vector/`（大批量向量）、`/telemetry/`（遥测上报，低安全级别，链路元数据）、
 * `/auth/login`（登录本身——此时还没有 token / MAC 密钥 / 身份，无从签名）、
 * `/auth/refresh`（刷新——access_token 已过期，refresh_token 是唯一凭据，与 login 同级）。
 */
export const EXEMPT_API_PARTS: readonly string[] = [
    '/vector/',
    '/telemetry/',
    '/logs/',
    '/auth/login',
    '/auth/refresh',
]

/** 摘要新鲜度窗口（秒）。云端与客户端的容忍上限。 */
export const MAC_MAX_SKEW_SEC = 300

/** 摘要算法标识，随头一起上行，便于将来平滑换算法。 */
export const MAC_ALG = 'sha256'

/** 参与摘要的字段（不含密钥本身）。顺序固定，改动即协议变更。 */
export interface MacInput {
    merchantId: string
    departmentId: string
    userId: string
    /** Unix 秒 */
    timestamp: number
    method: string
    /** 完整 path（含 query），需与实际请求一致 */
    path: string
    /** 请求体；空 body 传 `undefined` 或 `''` */
    body?: unknown
}

/** 拼出待签名的规范串。分行符分隔，避免字段边界歧义（`ab|c` vs `a|bc`）。 */
export function canonicalize(i: MacInput): string {
    return [
        i.merchantId,
        i.departmentId,
        i.userId,
        String(i.timestamp),
        i.method.toUpperCase(),
        i.path,
        bodyHash(i.body),
    ].join('\n')
}

/** body 的十六进制 SHA-256。空 body 用固定串，使「无 body」也是一个确定的值。 */
export function bodyHash(body: unknown): string {
    if (body === undefined || body === null) return 'empty'
    if (typeof body === 'string') return createHash('sha256').update(body, 'utf8').digest('hex')
    return createHash('sha256').update(JSON.stringify(body) ?? '', 'utf8').digest('hex')
}

/** 该路径是否免签。 */
export function isExempt(path: string): boolean {
    return EXEMPT_API_PARTS.some(part => path.includes(part))
}

/**
 * 算摘要（十六进制）。
 *
 * 密钥按约定用**十六进制字符串**传入，以便与 KMS 侧一致；
 * 传原始字符串当密钥是常见错误，故这里显式解析并校验长度。
 */
export function computeMac(input: MacInput, keyHex: string): string {
    const key = Buffer.from(keyHex, 'hex')
    if (key.length !== 32) {
        throw new Error(
            `[request-mac] 密钥必须是 32 字节（64 位十六进制），实际 ${key.length} 字节。` +
            '直接把口令字符串当十六进制传进来会得到错误的密钥长度。',
        )
    }
    return createHmac('sha256', key).update(canonicalize(input), 'utf8').digest('hex')
}

/** 常量时间比较，避免按字节短路带来的时序侧信道。长度不等也算不匹配。 */
export function verifyMac(a: string, b: string): boolean {
    if (a.length !== b.length) return false
    return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))
}
