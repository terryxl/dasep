/**
 * 微信 iLink Bot API 适配器（G2 真实实现，Python→TS 移植自 Hermes
 * `plugins/platforms/weixin/adapter.py`，main 分支可见）。
 *
 * 协议本质（真源、官方）：个人微信 via 腾讯 iLink Bot API。
 *   - 二维码登录：GET /ilink/bot/get_bot_qrcode?bot_type=3 → qrcode(轮询令牌) +
 *     qrcode_img_content(扫码内容)；GET /ilink/bot/get_qrcode_status?qrcode= 推进状态机
 *     wait/scaned/expired/confirmed，confirmed 回 ilink_bot_id + bot_token + baseurl + ilink_user_id。
 *   - 收消息：POST /ilink/bot/getupdates（HTTP 长轮询），Bearer 鉴权，sync_buf 游标推进。
 *   - 发消息：POST /ilink/bot/sendmessage，回显对方 context_token（同一会话多轮上下文）。
 *   - 媒体：AES-128-ECB 加密后走 CDN（getconfig 拿 ticket，getuploadurl 拿上传地址）。
 *
 * 实现约束 / 已知缺口（上线前需真机校准）：
 *   - `ILINK_APP_ID` / `ILINK_APP_CLIENT_VERSION` 取自 Hermes 真源常量；若 iLink 平台改版需复核。
 *   - `_headers` 的 `X-WECHAT-UIN` 为每次请求随机 4 字节 uint32 的 base64（无状态，仅防重放）。
 *   - 媒体（图/音/视频/文件）已实现 加密/解密 + CDN 下载 助手函数；轮询循环里落地的媒体解析
 *     以文本为主，媒体条目提取为 TODO（无真机无法穷举 item_list 形态）。
 */
import { createCipheriv, createDecipheriv } from 'node:crypto'
import { Buffer } from 'node:buffer'
import type { ImQrPayload, ImQrStatus } from '@dasep-ai/common'
import { DASEP_IM_CHANNEL, IM_NS } from '@dasep-ai/common'

// ── 常量（取自 Hermes weixin/adapter.py 真源）──────────────────────────────
const ILINK_BASE_URL = 'https://ilinkai.weixin.qq.com'
const WEIXIN_CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c'
const ILINK_APP_ID = 'bot'
const ILINK_APP_CLIENT_VERSION = (2 << 16) | (2 << 8) | 0 // 0x020200 = 131584
const CHANNEL_VERSION = '2.2.0'

const EP_GET_BOT_QR = 'ilink/bot/get_bot_qrcode'
const EP_GET_QR_STATUS = 'ilink/bot/get_qrcode_status'
const EP_GET_UPDATES = 'ilink/bot/getupdates'
const EP_SEND_MESSAGE = 'ilink/bot/sendmessage'
const EP_GET_CONFIG = 'ilink/bot/getconfig'
const EP_GET_UPLOAD_URL = 'ilink/bot/getuploadurl'

const QR_TIMEOUT_MS = 35_000
const LONG_POLL_TIMEOUT_MS = 35_000
const API_TIMEOUT_MS = 15_000

const MSG_TYPE_BOT = 2
const MSG_STATE_FINISH = 2
const ITEM_TEXT = 1

const BOT_TYPE = '3'

// ── 类型 ───────────────────────────────────────────────────────────────────
export interface WechatCredentials {
  accountId: string
  token: string
  baseUrl: string
  userId: string
}

export interface WechatInboundMessage {
  messageId: string
  fromUserId: string
  toUserId: string
  chatType: 'dm' | 'group'
  chatId: string
  text: string
  contextToken: string
  raw: Record<string, unknown>
}

// ── 底层 HTTP ───────────────────────────────────────────────────────────────
function randomUin(): string {
  // Hermes: base64(str(int.from_bytes(secrets.token_bytes(4), 'big')))
  const n = Math.floor(Math.random() * 0xffffffff)
  return Buffer.from(String(n)).toString('base64')
}

function authHeaders(token: string | null, body?: string): Record<string, string> {
  const h: Record<string, string> = {
    'Content-Type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    'X-WECHAT-UIN': randomUin(),
    'iLink-App-Id': ILINK_APP_ID,
    'iLink-App-ClientVersion': String(ILINK_APP_CLIENT_VERSION),
  }
  if (token) h.Authorization = `Bearer ${token}`
  if (body !== undefined) h['Content-Length'] = String(Buffer.byteLength(body))
  return h
}

async function apiGet(baseUrl: string, endpoint: string, timeoutMs: number): Promise<Record<string, unknown>> {
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, '')}/${endpoint}`, {
      method: 'GET',
      headers: {
        'iLink-App-Id': ILINK_APP_ID,
        'iLink-App-ClientVersion': String(ILINK_APP_CLIENT_VERSION),
      },
      signal: ctrl.signal,
    })
    const text = await res.text()
    if (!res.ok) throw new Error(`iLink GET ${endpoint} HTTP ${res.status}: ${text.slice(0, 200)}`)
    return JSON.parse(text) as Record<string, unknown>
  } finally {
    clearTimeout(t)
  }
}

async function apiPost(
  baseUrl: string,
  endpoint: string,
  payload: Record<string, unknown>,
  token: string | null,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const body = JSON.stringify({ ...payload, base_info: { channel_version: CHANNEL_VERSION } })
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, '')}/${endpoint}`, {
      method: 'POST',
      headers: authHeaders(token, body),
      body,
      signal: ctrl.signal,
    })
    const text = await res.text()
    if (!res.ok) throw new Error(`iLink POST ${endpoint} HTTP ${res.status}: ${text.slice(0, 200)}`)
    return JSON.parse(text) as Record<string, unknown>
  } finally {
    clearTimeout(t)
  }
}

// ── 二维码登录 ───────────────────────────────────────────────────────────────
export interface WechatQr {
  /** 轮询用的令牌（前端二维码应编码此串）。 */
  qrcode: string
  /** 扫码内容（liteapp URL）。 */
  qrImgContent: string
}

export async function wechatFetchQr(baseUrl: string = ILINK_BASE_URL): Promise<WechatQr> {
  const resp = await apiGet(baseUrl, `${EP_GET_BOT_QR}?bot_type=${BOT_TYPE}`, QR_TIMEOUT_MS)
  const qrcode = String(resp.qrcode ?? '')
  const qrImgContent = String(resp.qrcode_img_content ?? '')
  if (!qrcode) throw new Error('iLink 返回缺少 qrcode')
  return { qrcode, qrImgContent }
}

export interface WechatQrPollResult {
  status: Exclude<ImQrStatus, 'cancelled' | 'connected'>
  creds?: WechatCredentials
  /** scaned_but_redirect 时服务端下发的重定向 base url。 */
  redirectHost?: string
}

export async function wechatPollQrStatus(
  qrcode: string,
  baseUrl: string = ILINK_BASE_URL,
): Promise<WechatQrPollResult> {
  const resp = await apiGet(baseUrl, `${EP_GET_QR_STATUS}?qrcode=${encodeURIComponent(qrcode)}`, QR_TIMEOUT_MS)
  const raw = String(resp.status ?? 'wait')
  if (raw === 'confirmed') {
    const creds: WechatCredentials = {
      accountId: String(resp.ilink_bot_id ?? ''),
      token: String(resp.bot_token ?? ''),
      baseUrl: String(resp.baseurl ?? baseUrl),
      userId: String(resp.ilink_user_id ?? ''),
    }
    if (!creds.accountId || !creds.token) throw new Error('iLink confirmed 但凭证不完整')
    return { status: 'confirmed', creds }
  }
  if (raw === 'scaned_but_redirect' && resp.redirect_host) {
    // iLink 扫码触发区域重定向（大陆/海外），沿用 Hermes：保持 scanned 并切 base url。
    return { status: 'scanned', redirectHost: String(resp.redirect_host) }
  }
  // iLink 原始拼写 scaned → 归一化为 scanned；wait → pending。
  const norm: WechatQrPollResult['status'] =
    raw === 'wait' ? 'pending' : raw === 'scaned' ? 'scanned' : (raw as WechatQrPollResult['status'])
  return { status: norm }
}

// ── 二维码会话（QR 模式下由 im-rpc 持有，内部定时器推进状态机）──────────────
export class WechatQrSession {
  payload: ImQrPayload
  private qrcode: string
  private baseUrl: string
  private timer: ReturnType<typeof setInterval> | null = null
  private onConfirmed?: (creds: WechatCredentials) => void

  constructor(sessionId: string, qr: WechatQr, baseUrl: string, expiresAt: number) {
    this.qrcode = qr.qrcode
    this.baseUrl = baseUrl
    // 前端二维码编码 qrcode 令牌（与状态轮询同源）；qrImgContent 作为备选扫码内容。
    this.payload = {
      sessionId,
      channel: 'wechat',
      content: qr.qrcode,
      expiresAt,
      status: 'pending',
      connectMode: 'qr',
      hint: qr.qrImgContent || undefined,
    }
  }

  start(onConfirmed: (creds: WechatCredentials) => void): void {
    this.onConfirmed = onConfirmed
    this.timer = setInterval(() => void this.tick(), 1500)
  }

  private async tick(): Promise<void> {
    if (this.payload.status === 'confirmed' || this.payload.status === 'expired') return
    if (this.payload.expiresAt < Date.now()) {
      this.payload.status = 'expired'
      this.stop()
      return
    }
    try {
      const r = await wechatPollQrStatus(this.qrcode, this.baseUrl)
      if (r.redirectHost) this.baseUrl = `https://${r.redirectHost}`
      if (r.status === 'scanned') this.payload.status = 'scanned'
      else if (r.status === 'confirmed' && r.creds) {
        this.payload.status = 'confirmed'
        this.stop()
        this.onConfirmed?.(r.creds)
      } else if (r.status === 'expired') {
        this.payload.status = 'expired'
        this.stop()
      }
    } catch {
      // 轮询失败不翻状态，等下次重试（iLink 偶发超时正常）。
    }
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
  }
}

// ── 媒体：AES-128-ECB + CDN ─────────────────────────────────────────────────
export function aes128EcbEncrypt(plaintext: Buffer, key: Buffer): Buffer {
  const cipher = createCipheriv('aes-128-ecb', key, null as unknown as Buffer)
  cipher.setAutoPadding(true)
  return Buffer.concat([cipher.update(plaintext), cipher.final()])
}

export function aes128EcbDecrypt(ciphertext: Buffer, key: Buffer): Buffer {
  const decipher = createDecipheriv('aes-128-ecb', key, null as unknown as Buffer)
  decipher.setAutoPadding(true)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

function parseAesKey(aesKeyB64: string): Buffer {
  const decoded = Buffer.from(aesKeyB64, 'base64')
  if (decoded.length === 16) return decoded
  const text = decoded.toString('ascii')
  if (text && /^[0-9a-fA-F]{32}$/.test(text)) return Buffer.from(text, 'hex')
  throw new Error(`非预期 aes_key 格式（解码后 ${decoded.length} 字节）`)
}

export async function downloadAndDecryptMedia(
  cdnBaseUrl: string,
  encryptedQueryParam: string | null,
  aesKeyB64: string | null,
  fullUrl?: string,
  timeoutSeconds = 30,
): Promise<Buffer> {
  let url: string
  if (encryptedQueryParam) {
    url = `${cdnBaseUrl.replace(/\/$/, '')}/download?encrypted_query_param=${encodeURIComponent(encryptedQueryParam)}`
  } else if (fullUrl) {
    url = fullUrl
  } else {
    throw new Error('媒体项既没有 encrypt_query_param 也没有 full_url')
  }
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), timeoutSeconds * 1000)
  try {
    const res = await fetch(url, { signal: ctrl.signal })
    const buf = Buffer.from(await res.arrayBuffer())
    return aesKeyB64 ? aes128EcbDecrypt(buf, parseAesKey(aesKeyB64)) : buf
  } finally {
    clearTimeout(t)
  }
}

// ── 已连接会话（长轮询收消息 + 发消息）───────────────────────────────────────
function extractText(itemList: Array<Record<string, unknown>>): string {
  for (const item of itemList) {
    if (item.type === ITEM_TEXT) {
      const text = String((((item.text_item as Record<string, unknown>) ?? {}) as Record<string, unknown>).text ?? '')
      return text
    }
  }
  return ''
}

function guessChatType(message: Record<string, unknown>, accountId: string): { chatType: 'dm' | 'group'; chatId: string } {
  const roomId = String(message.room_id ?? message.chat_room_id ?? '')
  const toUserId = String(message.to_user_id ?? '')
  if (roomId || (toUserId && accountId && toUserId !== accountId && message.msg_type === 1)) {
    return { chatType: 'group', chatId: roomId || toUserId || String(message.from_user_id ?? '') }
  }
  return { chatType: 'dm', chatId: String(message.from_user_id ?? '') }
}

export type WechatMessageHandler = (msg: WechatInboundMessage) => void

export class WechatConnection {
  readonly creds: WechatCredentials
  private syncBuf = ''
  private timer: ReturnType<typeof setInterval> | null = null
  private running = false
  private contextTokens = new Map<string, string>()
  private onMessage?: WechatMessageHandler

  constructor(creds: WechatCredentials) {
    this.creds = creds
  }

  start(onMessage: WechatMessageHandler): void {
    this.onMessage = onMessage
    this.running = true
    this.timer = setInterval(() => void this.pollOnce(), LONG_POLL_TIMEOUT_MS)
    void this.pollOnce()
  }

  private async pollOnce(): Promise<void> {
    if (!this.running) return
    try {
      const resp = (await apiPost(
        this.creds.baseUrl,
        EP_GET_UPDATES,
        { get_updates_buf: this.syncBuf },
        this.creds.token,
        LONG_POLL_TIMEOUT_MS,
      )) as Record<string, unknown>
      const ret = Number(resp.ret ?? 0)
      const errcode = Number(resp.errcode ?? 0)
      if (ret !== 0 || errcode !== 0) return // 会话过期等错误：长轮询自然重试
      const msgs = (resp.msgs as Array<Record<string, unknown>>) ?? []
      for (const m of msgs) this.handleMessage(m)
      const next = String(resp.get_updates_buf ?? '')
      if (next && next !== this.syncBuf) this.syncBuf = next
    } catch {
      // 长轮询超时/网络抖动：下轮重试。
    }
  }

  private handleMessage(message: Record<string, unknown>): void {
    const fromUserId = String(message.from_user_id ?? '')
    const contextToken = String(message.context_token ?? '')
    if (fromUserId && contextToken) this.contextTokens.set(fromUserId, contextToken)
    const { chatType, chatId } = guessChatType(message, this.creds.accountId)
    const itemList = (message.item_list as Array<Record<string, unknown>>) ?? []
    const text = extractText(itemList)
    this.onMessage?.({
      messageId: String(message.message_id ?? ''),
      fromUserId,
      toUserId: String(message.to_user_id ?? ''),
      chatType,
      chatId,
      text,
      contextToken,
      raw: message,
    })
  }

  /** 发文本消息；缺省携带对端最近一次 context_token（保持会话上下文）。 */
  async send(toUserId: string, text: string, contextToken?: string): Promise<void> {
    const token = contextToken ?? this.contextTokens.get(toUserId) ?? undefined
    const itemList = [{ type: ITEM_TEXT, text_item: { text } }]
    await apiPost(
      this.creds.baseUrl,
      EP_SEND_MESSAGE,
      {
        msg: {
          from_user_id: '',
          to_user_id: toUserId,
          client_id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          message_type: MSG_TYPE_BOT,
          message_state: MSG_STATE_FINISH,
          item_list: itemList,
          ...(token ? { context_token: token } : {}),
        },
      },
      this.creds.token,
      API_TIMEOUT_MS,
    )
  }

  stop(): void {
    this.running = false
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
  }
}

export { ILINK_BASE_URL, WEIXIN_CDN_BASE_URL }
