/**
 * QQ 官方机器人 v2 网关客户端（零第三方依赖）。
 *
 * ## 为什么自己连，而不是用 `@tencent-connect/dsh-qqbot`
 *
 * 那个插件把 QQ 消息喂给它**自己起的 agent**（`agent.followup()`），与数字员工无关 —— 装它只能
 * 「在 QQ 里聊 DSH」，不能让 QQ 消息进某个员工。要按 `dasep_im_binding` 路由，就必须自己持有这
 * 条连接：官方 v2 OpenAPI 只有 HTTP + WebSocket 两件事，Node 22 内置 `fetch`/`WebSocket` 足够，
 * 不引第三方包（也避免模块依赖跟着 SDK 版本漂）。
 *
 * ## 协议要点（踩坑记）
 *
 * - 取 token：`POST https://bots.qq.com/app/getAppAccessToken {appId, clientSecret}` → `{access_token, expires_in}`；
 *   ⚠️ 字段是 `clientSecret`，写 `appSecret` 会得到 HTTP 200 + `{"code":100016,"message":"invalid appid or secret"}`。
 *   官方文档写的是 camelCase，返回是 snake_case，两种都读一遍更稳。
 * - 取网关：`GET https://api.sgroup.qq.com/gateway`（带 `Authorization: QQBot <token>`）→ `{url}`。
 * - 连接：收到 `op=10`（hello）后先起心跳（`op=1` 带最近 seq），再 `op=2` identify：
 *   `{token: 'QQBot <token>', intents: 1 << 25, shard: [0,1], properties: {}}`。
 *   `1 << 25` = `GROUP_AND_C2C_EVENT`，群 @ 消息与单聊消息都在里面；多订阅其他 intent 会因
 *   「未开通权限」被网关直接断开。
 * - 事件：`op=0` + `t` = `C2C_MESSAGE_CREATE` / `GROUP_AT_MESSAGE_CREATE`。
 * - 发消息：`POST /v2/users/{user_openid}/messages` 或 `/v2/groups/{group_openid}/messages`，
 *   带 `msg_id` 就是被动回复（单聊 60 分钟 / 群 5 分钟窗口），不带就是主动消息（**每月 4 条**）。
 *   同一个 `msg_id` 多次回复必须给不同的 `msg_seq`，否则第二条起直接失败。
 * - 同一事件会被重复推送（官方为保证可达），按 `d.id` 去重。
 */

/** QQ 事件订阅位：群 @ 消息 + 单聊消息。 */
import { getDefaultLogger, logCatch } from '@dasep-ai/common'

const log = () => getDefaultLogger('dasep-employee.im')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/im/qq-gateway.ts' }

const INTENTS = 1 << 25
const API_BASE = 'https://api.sgroup.qq.com'
const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken'

/**
 * 单条文本上限（字）。官方单条 content 上限约 4500，这里取 1200 —— 手机 QQ 里一条 4500 字
 * 的墙几乎没人读完，切小一点还能在一句用户消息的被动窗口里多塞几段（最多 4 段）。
 */
const TEXT_LIMIT = 1200
/** 一条入站消息最多回几段（官方：每条消息最多回复 4 次）。 */
const MAX_CHUNKS = 4

/** 归一后的入站消息（与 `ImBridgeInboundMessage` 对齐，只留桥接需要的字段）。 */
export interface QqInboundMessage {
  chatType: 'dm' | 'group'
  /** dm = 用户 openid；group = 群 openid。 */
  chatId: string
  /** 发言者 openid（dm 与 chatId 相同）。 */
  userId: string
  /** 对方昵称（QQ 通常不给，留空由上层回落）。 */
  userName: string
  text: string
  /** 入站消息 id —— 被动回复的凭据（`msg_id`）。 */
  messageId: string
}

export interface QqSendRequest {
  chatType: 'dm' | 'group'
  to: string
  text: string
  /**
   * 被动回复用的入站消息 id。省略 = 主动消息（每月 4 条额度，超了官方直接拒）。
   * 上层应从「最近一条该会话的入站消息」取，且注意有效期（dm 60 分钟 / group 5 分钟）。
   */
  msgId?: string
}

export interface QqGatewayOptions {
  appId: string
  appSecret: string
  /** 收到消息（已归一、已去重）。抛错只记日志，不影响连接。 */
  onMessage: (msg: QqInboundMessage) => void | Promise<void>
  /** 连接状态变化（true=已 identify 成功进入收发态）。 */
  onStatus?: (connected: boolean, detail?: string) => void
}

/** 最小 WebSocket 面（不依赖 DOM lib / @types/ws，Node 22 的全局 WebSocket 满足它）。 */
interface WsLike {
  send(data: string): void
  close(code?: number, reason?: string): void
  onopen: (() => void) | null
  onmessage: ((ev: { data: unknown }) => void) | null
  onclose: ((ev: { code?: number; reason?: string }) => void) | null
  onerror: ((ev: unknown) => void) | null
}
type WsCtor = new (url: string) => WsLike

function webSocketCtor(): WsCtor | undefined {
  const g = globalThis as unknown as { WebSocket?: WsCtor }
  return typeof g.WebSocket === 'function' ? g.WebSocket : undefined
}

/** 按上限切分文本（优先在换行/句末断开，避免把句子劈成两半）。 */
export function splitText(text: string, limit = TEXT_LIMIT, maxChunks = MAX_CHUNKS): string[] {
  const src = text.replace(/\r\n/g, '\n').trim()
  if (src === '') return []
  const out: string[] = []
  let rest = src
  while (rest !== '' && out.length < maxChunks) {
    if (rest.length <= limit) {
      out.push(rest)
      rest = ''
      break
    }
    const head = rest.slice(0, limit)
    // 断点优先级：换行 > 句号/问号/叹号 > 空格；都没有就硬切。
    const cut = (() => {
      const nl = head.lastIndexOf('\n')
      if (nl > limit * 0.5) return nl + 1
      const punc = Math.max(head.lastIndexOf('。'), head.lastIndexOf('！'), head.lastIndexOf('？'), head.lastIndexOf('.'))
      if (punc > limit * 0.5) return punc + 1
      const sp = head.lastIndexOf(' ')
      if (sp > limit * 0.5) return sp + 1
      return limit
    })()
    out.push(rest.slice(0, cut).trimEnd())
    rest = rest.slice(cut).trimStart()
  }
  if (rest !== '') {
    // 超过 4 段：最后一段加省略提示（比静默截断好排查）。
    const last = out[out.length - 1] ?? ''
    out[out.length - 1] = `${last}\n……（内容过长，其余部分请回 dasep 查看）`
  }
  return out
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** QQ 网关连接（一个实例 = 一个机器人 AppID）。 */
export class QqGateway {
  private readonly appId: string
  private readonly appSecret: string
  private readonly onMessage: QqGatewayOptions['onMessage']
  private readonly onStatus: QqGatewayOptions['onStatus']

  private token: { value: string; expiresAt: number } | null = null
  private ws: WsLike | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private stopped = true
  private connected = false
  private attempt = 0
  private lastSeq: number | null = null
  /** 已处理过的入站消息 id（官方会重复推送；只留最近 500 条）。 */
  private readonly seen: string[] = []
  private readonly seenSet = new Set<string>()
  /** 每个 msg_id 已用到的 msg_seq（同一条入站消息的多次回复要递增）。 */
  private readonly seqByMsg = new Map<string, number>()

  constructor(opts: QqGatewayOptions) {
    this.appId = opts.appId
    this.appSecret = opts.appSecret
    this.onMessage = opts.onMessage
    this.onStatus = opts.onStatus
  }

  /** 是否已 identify 成功（可收发）。 */
  isConnected(): boolean {
    return this.connected
  }

  /** 启动（幂等）：失败不抛，按退避重试 —— 网络抖动不该让模块 apply 失败。 */
  async start(): Promise<void> {
    if (!this.stopped) return
    this.stopped = false
    await this.connect()
  }

  /** 停止：摘心跳、关连接、不再重连。 */
  stop(): void {
    this.stopped = true
    this.connected = false
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    const ws = this.ws
    this.ws = null
    if (ws !== null) {
      try {
        ws.close(1000, 'dasep stop')
      } catch (err) {
        log().warn('QQ 网关停止时关闭连接失败（已断开可忽略）', { where: `${WHERE.file}#stop()`, err: String(err) })
      }
    }
    this.onStatus?.(false, 'stopped')
  }

  /**
   * 发一条文本（自动切分、自动带被动回复凭据）。
   *
   * 返回 false = 一条都没发出去（连接不可用 / 官方拒收，原因看日志）。
   * 主动消息（无 msgId）受「每月 4 条」限制，被拒是常态，不是 bug。
   */
  async sendText(req: QqSendRequest): Promise<boolean> {
    await this.ready()
    const chunks = splitText(req.text)
    if (chunks.length === 0) return true
    let token: string
    try {
      token = await this.accessToken()
    } catch (err) {
      log().warn('QQ 网关获取 access_token 失败，发送中止', { where: `${WHERE.file}#sendText()`, err: String(err) })
      return false
    }
    const url =
      req.chatType === 'dm'
        ? `${API_BASE}/v2/users/${encodeURIComponent(req.to)}/messages`
        : `${API_BASE}/v2/groups/${encodeURIComponent(req.to)}/messages`
    let sent = 0
    for (const chunk of chunks) {
      const body: Record<string, unknown> = { content: chunk, msg_type: 0 }
      if (req.msgId !== undefined && req.msgId !== '') {
        body.msg_id = req.msgId
        body.msg_seq = this.nextSeq(req.msgId)
      }
      const ok = await this.postMessage(url, body)
      if (!ok) break
      sent += 1
    }
    return sent > 0
  }

  /** 发一条带内嵌按钮的文本（目标菜单用；按钮点击回调是 `INTERACTION_CREATE`）。 */
  async sendTextWithKeyboard(req: QqSendRequest, keyboard: { id?: string; rows?: unknown[] }): Promise<boolean> {
    await this.ready()
    let token: string
    try {
      token = await this.accessToken()
    } catch (err) {
      log().warn('QQ 网关获取 access_token 失败，发送中止', { where: `${WHERE.file}#sendTextWithKeyboard()`, err: String(err) })
      return false
    }
    const url =
      req.chatType === 'dm'
        ? `${API_BASE}/v2/users/${encodeURIComponent(req.to)}/messages`
        : `${API_BASE}/v2/groups/${encodeURIComponent(req.to)}/messages`
    const body: Record<string, unknown> = {
      content: req.text.slice(0, TEXT_LIMIT),
      msg_type: 0,
      // 短形式（只传 id）最省事：按钮内容在开放平台后台配，改文案不用发版。
      keyboard: keyboard.id !== undefined ? { id: keyboard.id } : { content: { rows: keyboard.rows ?? [] } },
    }
    if (req.msgId !== undefined && req.msgId !== '') {
      body.msg_id = req.msgId
      body.msg_seq = this.nextSeq(req.msgId)
    }
    return this.postMessage(url, body)
  }

  // ── 内部：连接生命周期 ──────────────────────────────────────────────

  /** 等连接就绪（用于发送前；不在收发态就直接失败，不排队）。 */
  private async ready(): Promise<void> {
    if (this.connected) return
    if (this.stopped) await this.start()
  }

  private async connect(): Promise<void> {
    if (this.stopped) return
    try {
      const token = await this.accessToken(true)
      const res = await fetch(`${API_BASE}/gateway`, {
        headers: { Authorization: `QQBot ${token}` },
      })
      if (!res.ok) throw new Error(`取网关失败：HTTP ${res.status} ${await safeText(res)}`)
      const body = (await res.json()) as { url?: string }
      const url = typeof body.url === 'string' ? body.url : ''
      if (url === '') throw new Error('网关地址为空')
      const Ctor = webSocketCtor()
      if (Ctor === undefined) throw new Error('当前 Node 无全局 WebSocket（需 Node 22+）')
      const ws = new Ctor(url)
      this.ws = ws
      this.bindWs(ws, token)
    } catch (err) {
      logCatch(log(), { ...WHERE, fn: 'connect' }, err)
      this.scheduleReconnect(err instanceof Error ? err.message : String(err))
    }
  }

  private bindWs(ws: WsLike, token: string): void {
    ws.onopen = () => {
      // 真正的收发态要等 hello → identify → READY；这里只记连接已建立。
      this.attempt = 0
    }
    ws.onmessage = (ev) => {
      const text = typeof ev.data === 'string' ? ev.data : ''
      if (text === '') return
      let payload: { op?: number; d?: unknown; s?: number; t?: string }
      try {
        payload = JSON.parse(text) as typeof payload
      } catch (err) {
        log().warn('QQ 网关收到非法 JSON 数据包（已忽略）', { where: `${WHERE.file}#bindWs()`, err: String(err) })
        return
      }
      if (typeof payload.s === 'number') this.lastSeq = payload.s
      switch (payload.op) {
        case 10: {
          // hello：起心跳 + identify
          const d = payload.d as { heartbeat_interval?: number } | undefined
          const interval = typeof d?.heartbeat_interval === 'number' ? d.heartbeat_interval : 30_000
          if (this.heartbeatTimer !== null) clearInterval(this.heartbeatTimer)
          this.heartbeatTimer = setInterval(() => this.sendRaw({ op: 1, d: this.lastSeq }), interval)
          this.sendRaw({ op: 2, d: { token: `QQBot ${token}`, intents: INTENTS, shard: [0, 1], properties: {} } })
          break
        }
        case 0: {
          const t = typeof payload.t === 'string' ? payload.t : ''
          if (t === 'READY') {
            this.connected = true
            this.onStatus?.(true, 'ready')
            log().info('QQ 网关已连接（WebSocket 已 identify，进入收发态）', { where: `${WHERE.file}#bindWs()` })
            return
          }
          void this.dispatch(t, payload.d)
          break
        }
        case 7: // 要求重连
        case 9: // invalid session
          this.scheduleReconnect(`op=${payload.op}`)
          break
        default:
          // 11 = 心跳 ack，其他忽略
          break
      }
    }
    ws.onclose = (ev) => {
      if (this.connected) {
        this.connected = false
        this.onStatus?.(false, `closed ${ev?.code ?? ''}`)
      }
      this.scheduleReconnect(`close ${ev?.code ?? ''}`)
    }
    ws.onerror = () => {
      // onclose 会跟着来，这里不重复处理
    }
  }

  private scheduleReconnect(reason: string): void {
    if (this.stopped) return
    this.connected = false
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    const ws = this.ws
    this.ws = null
    if (ws !== null) {
      try {
        ws.close()
      } catch (err) {
        log().warn('QQ 网关重连前关闭旧连接失败（已断开可忽略）', { where: `${WHERE.file}#scheduleReconnect()`, err: String(err) })
      }
    }
    if (this.reconnectTimer !== null) return
    this.attempt += 1
    const delay = Math.min(60_000, 1_000 * 2 ** Math.min(this.attempt, 6))
    log().info('QQ 网关开始重连', { where: `${WHERE.file}#scheduleReconnect()`, attempt: this.attempt, delayMs: delay, reason })
    if (delay >= 60_000) {
      log().warn('QQ 网关重连退避已达上限（60s），持续重试中', { where: `${WHERE.file}#scheduleReconnect()`, attempt: this.attempt })
    }
    this.onStatus?.(false, reason)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      void this.connect()
    }, delay)
  }

  private sendRaw(payload: Record<string, unknown>): void {
    const ws = this.ws
    if (ws === null) return
    try {
      ws.send(JSON.stringify(payload))
    } catch (err) {
      log().warn('QQ 网关发送失败（连接已断，等待重连）', { where: `${WHERE.file}#sendRaw()`, err: String(err) })
    }
  }

  // ── 内部：事件归一 ────────────────────────────────────────────────

  private async dispatch(t: string, d: unknown): Promise<void> {
    if (d === null || typeof d !== 'object') return
    const data = d as Record<string, unknown>
    const messageId = typeof data.id === 'string' ? data.id : ''
    if (messageId === '') return
    if (this.seenSet.has(messageId)) return
    this.remember(messageId)

    if (t === 'C2C_MESSAGE_CREATE') {
      const author = data.author !== null && typeof data.author === 'object' ? (data.author as Record<string, unknown>) : {}
      const openid = typeof author.user_openid === 'string' ? author.user_openid : typeof author.id === 'string' ? author.id : ''
      if (openid === '') return
      await this.emit({
        chatType: 'dm',
        chatId: openid,
        userId: openid,
        userName: typeof author.username === 'string' ? author.username : '',
        text: typeof data.content === 'string' ? data.content : '',
        messageId,
      })
      return
    }
    if (t === 'GROUP_AT_MESSAGE_CREATE') {
      const author = data.author !== null && typeof data.author === 'object' ? (data.author as Record<string, unknown>) : {}
      const memberOpenid =
        typeof author.member_openid === 'string' ? author.member_openid : typeof author.id === 'string' ? author.id : ''
      const groupOpenid = typeof data.group_openid === 'string' ? data.group_openid : ''
      if (groupOpenid === '') return
      await this.emit({
        chatType: 'group',
        chatId: groupOpenid,
        userId: memberOpenid === '' ? groupOpenid : memberOpenid,
        userName: typeof author.username === 'string' ? author.username : '',
        text: typeof data.content === 'string' ? data.content : '',
        messageId,
      })
    }
    // 其他事件（INTERACTION_CREATE 等）暂不处理：按钮回调留给下一版目标菜单。
  }

  private async emit(msg: QqInboundMessage): Promise<void> {
    try {
      await this.onMessage(msg)
    } catch (err) {
      log().warn('QQ 网关路由上层消息失败（不影响连接）', { where: `${WHERE.file}#emit()`, chatType: msg.chatType, chatId: msg.chatId, err: String(err) })
    }
  }

  private remember(id: string): void {
    this.seen.push(id)
    this.seenSet.add(id)
    if (this.seen.length > 500) {
      const drop = this.seen.shift()
      if (drop !== undefined) this.seenSet.delete(drop)
    }
  }

  // ── 内部：HTTP ────────────────────────────────────────────────────

  /**
   * 取 access_token（失败**抛错**：把官方给的原因带出来，别让上层只能看到「失败」两个字）。
   *
   * ## 踩坑（2026-11-01 手机 QQ 一直「连接中」的根因）
   *
   * 请求体字段是 **`clientSecret`**，不是 `appSecret`。写错时服务端照样回 **HTTP 200**，
   * body 是 `{"code":100016,"message":"invalid appid or secret"}` —— 只看 `res.ok` 会把
   * 「密钥错」伪装成「网络失败」，通道无限重连、手机端一直转圈。
   * 另外 `expires_in` 实际是**字符串** `"7200"`，要按数值解析（否则走默认值，虽不出错但不严谨）。
   */
  private async accessToken(force = false): Promise<string> {
    const now = Date.now()
    if (!force && this.token !== null && now < this.token.expiresAt - 60_000) return this.token.value
    const res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appId: this.appId, clientSecret: this.appSecret }),
    })
    const raw = await safeText(res)
    if (!res.ok) throw new Error(`取 access_token 失败：HTTP ${res.status} ${raw}`)
    let body: Record<string, unknown>
    try {
      body = JSON.parse(raw) as Record<string, unknown>
    } catch (err) {
      logCatch(log(), { ...WHERE, fn: 'accessToken' }, err, { raw: raw.slice(0, 200) })
      throw new Error(`取 access_token 失败：返回非 JSON ${raw}`)
    }
    // 文档写 camelCase、实际返回 snake_case：两种都认。
    const value = typeof body.access_token === 'string' ? body.access_token : ''
    if (value === '') {
      const msg = typeof body.message === 'string' ? body.message : raw
      const code = body.code === undefined ? '' : `（code ${String(body.code)}）`
      // 常见：100016 = AppID/Secret 不匹配；100007 = 机器人被封禁/未上架。
      throw new Error(`取 access_token 失败：${msg}${code}`)
    }
    const expires = toNumber(body.expires_in) ?? toNumber(body.expiresIn) ?? 7200
    this.token = { value, expiresAt: now + expires * 1000 }
    return value
  }

  private nextSeq(msgId: string): number {
    const next = (this.seqByMsg.get(msgId) ?? 0) + 1
    this.seqByMsg.set(msgId, next)
    if (this.seqByMsg.size > 200) {
      // 只保留最近的：Map 迭代顺序 = 插入顺序，删最早的一批。
      const first = this.seqByMsg.keys().next()
      if (first.done !== true) this.seqByMsg.delete(first.value)
    }
    return next
  }

  private async postMessage(url: string, body: Record<string, unknown>): Promise<boolean> {
    for (const attempt of [0, 1]) {
      let token: string
      try {
        token = await this.accessToken(attempt === 1)
      } catch (err) {
        log().warn('QQ 网关获取 access_token 失败，发送中止', { where: `${WHERE.file}#postMessage()`, attempt, err: String(err) })
        return false
      }
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { Authorization: `QQBot ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
        if (res.ok) return true
        // 401/403 多半是 token 过期；换一个再试一次，其他错误直接失败（主动消息超额也在这里）。
        if (attempt === 0 && (res.status === 401 || res.status === 403)) continue
        return false
      } catch (err) {
        log().warn('QQ 网关发送消息网络异常', { where: `${WHERE.file}#postMessage()`, attempt, err: String(err) })
        if (attempt === 0) continue
        return false
      }
    }
    return false
  }
}

async function safeText(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 200)
  } catch (err) {
    log().warn('QQ 网关读取响应文本失败', { where: `${WHERE.file}#safeText()`, err: String(err) })
    return ''
  }
}

/** 官方 `expires_in` 有时回数字、有时回字符串 `"7200"`，统一转数字。 */
function toNumber(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    if (Number.isFinite(n)) return n
  }
  return null
}

/** 给上层用的「等一会儿」工具（重试/背压场景）。 */
export { sleep }
