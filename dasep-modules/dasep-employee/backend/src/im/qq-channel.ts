/**
 * QQ 通道（入站路由 + 出站回发）—— 让手机 QQ 直接给数字员工/团队发消息。
 *
 * ## 一条消息的完整旅程
 *
 * ```
 * 手机 QQ ──(官方网关 ws)──▶ QqGateway ──▶ route()
 *                                          ├─ 有绑定      → 绑定的员工/团队
 *                                          ├─ 前缀/@名字  → 临时改投（只这一条）
 *                                          ├─ 兜底目标    → 配置里的默认员工/团队
 *                                          └─ 都没有      → 回一条「怎么用」的引导
 *                                        员工: employeeApi.chatSend() + setReplyRoute()
 *                                        团队: employeeApi.teamChatSend()（真人身份）
 * 员工回合结束 → assistant-stream 聚合 → enqueueOutbox → 本模块 send() ──▶ 手机 QQ
 * ```
 *
 * ## 为什么回复要登记 `dasep_im_reply_route`
 *
 * 员工回合是**异步**的（模型跑完才知道说什么），而 QQ 的被动回复只认「刚收到的那条消息」的
 * `msg_id`。所以入站时把「这个 DSH 会话的回复该发到哪个 QQ 会话」写进路由表，回合结束时
 * （`employee-assembly.ts` 的聚合回调）查表、把文本塞进 outbox，再由此处带 `msg_id` 回发。
 *
 * ## 官方限制决定的三个取舍
 *
 * 1. **不做主动推送**：主动消息每月只有 4 条，员工一说话就推手机是不可能的。用户发一句，
 *    被动窗口（dm 60 分钟 / group 5 分钟）内的回复能发出去；超窗口的回复会失败并落在日志里。
 * 2. **群聊只在被 @ 时收到**（`GROUP_AT_MESSAGE_CREATE`），所以群聊里不能「旁听」——机器人
 *    没有「读全群消息」的权限。
 * 3. **同一 msg_id 最多回 4 次**：长回复由 `splitText` 切成最多 4 段。
 */
import { getDefaultLogger, type ImBridgeEmployeeApi, type ImBridgeTransportApi, type ImOutboundRequest } from '@dasep-ai/common'
import type { IImBridgeStore } from '../db/im-bridge-store.ts'
import { parseMentions } from '../domain/index.ts'
import { getEmployeeModuleSettings } from '../employee-settings-store.ts'
import { QqGateway, type QqInboundMessage } from './qq-gateway.ts'

const log = () => getDefaultLogger('dasep-employee.im.qq')

/** 被动回复窗口（官方：单聊 60 分钟 / 群聊 5 分钟）。留 5 分钟余量，避免卡在边界上。 */
const REPLY_WINDOW_MS = { dm: 55 * 60_000, group: 4 * 60_000 } as const

/** 通道依赖（仓储与服务由员工模块注入，通道本身不碰 DB）。 */
export interface QqChannelDeps {
  store: IImBridgeStore
  employeeApi: ImBridgeEmployeeApi
  /** 全库员工（名字/昵称匹配 + 帮助文案用）。 */
  listEmployees: () => Promise<Array<{ id: string; name: string; nickname?: string | null; status: string }>>
  getEmployee: (id: string) => Promise<{ id: string; name: string; status: string } | undefined>
  getTeam: (id: string) => Promise<{ id: string; name: string } | undefined>
  /** 团队名列表（帮助文案用）。 */
  listTeams: () => Promise<Array<{ id: string; name: string }>>
}

export interface QqChannelStatus {
  enabled: boolean
  configured: boolean
  connected: boolean
  appId: string
  detail: string
  /** 凭据来源：`config`（设置页手填）/ `plugin`（官方插件扫码落盘）/ `none`。 */
  source: 'config' | 'plugin' | 'none'
}

export interface QqChannel {
  /** 按当前配置启动（幂等；配置变了先 stop 再 start）。 */
  sync(): void
  stop(): void
  send(req: ImOutboundRequest): Promise<boolean>
  status(): QqChannelStatus
  /**
   * 团队聊天室里**员工发言**的镜像入口（由 chatStore 装饰器调用，fire-and-forget）。
   *
   * 只镜像员工发言：真人发言（包括从 QQ 转写进来的那条）不需要回声，系统回执也不镜像 ——
   * 否则用户在手机上会看到自己刚说的话被机器人复述一遍。
   * 1.5 秒内的多条合成一条发出，避免一个 Lead 播报刷满 4 次回复额度。
   */
  mirrorTeamSay(input: { teamId: string; senderName: string; content: string }): void
  /** 挂到 `ctx.dasepImApi` 给员工模块的 outbox 消费者用。 */
  api: ImBridgeTransportApi
}

type Target = {
  kind: 'employee' | 'team'
  id: string
  name: string
  /** 命中方式：显式绑定 / 本条消息里的 @名字 / 本会话上一次的目标 / 兜底目标。 */
  matchedBy: 'binding' | 'inline' | 'last' | 'default'
  /** 仅 matchedBy='inline' 时：本条消息里命中的名字/昵称，用于剥掉路由前缀再判意图。 */
  inlineName?: string
}

/**
 * 剥掉 IM 的临时路由前缀（`@小丽 …` / `小丽，…`），只用于判意图与任务标题。
 * 投喂仍用原文：员工看到自己被点名是既有行为，不能改。只在 matchedBy='inline' 时调用；
 * 名字不在句首就原样返回，绝不误删正文。导出为纯函数便于回归断言与其它 IM 通道复用。
 */
export function stripRoutePrefix(text: string, inlineName?: string): string {
  if (inlineName === undefined || inlineName === '') return text
  const escaped = inlineName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const body = text.replace(new RegExp(`^\\s*[@＠]?${escaped}[\\s,，:：]+`, 'u'), '').trim()
  return body === '' ? text.trim() : body
}

/**
 * 创建 QQ 通道。
 *
 * 注意：**不在这里读配置并启动**——`sync()` 由员工模块在 apply 末尾与其设置变更时调用，
 * 这样「设置页改了 AppID → 无需重启」也能成立（60s 巡检会再 sync 一次兜底）。
 */
export function createQqChannel(deps: QqChannelDeps): QqChannel {
  let gateway: QqGateway | null = null
  /** 当前生效的配置指纹（AppID+Secret+开关）；变了才重建连接。 */
  let currentKey = ''
  let connected = false
  let detail = 'idle'
  /** 每个外部会话最近一条入站消息（被动回复凭据 + 时间戳）。 */
  const lastInbound = new Map<string, { messageId: string; at: number }>()
  /** 已处理的入站消息 id（网关内也去重，这里是双保险，防 route 重入）。 */
  const handled = new Set<string>()

  const chatKey = (chatType: 'dm' | 'group', chatId: string): string => `${chatType}:${chatId}`

  function stopGateway(): void {
    if (gateway !== null) {
      gateway.stop()
      gateway = null
    }
    connected = false
  }

  /**
   * 生效凭据：**只认 `employeeModule.im`**（设置页 / IM 绑定页扫码写的就是这一份）。
   *
   * 2026-11-01 晚明确：主程序插件扫码绑的是「插件自己的机器人」，本通道绑的是「员工自己的机器人」，
   * 两套各用各的 appId。所以这里**绝不**去读插件落盘的凭据 —— 否则会把插件的机器人也收进来 → 双回。
   */
  function resolveCreds(): {
    enabled: boolean
    appId: string
    appSecret: string
    source: 'config' | 'plugin' | 'none'
  } {
    const cfg = getEmployeeModuleSettings().im
    return {
      enabled: cfg.qqEnabled,
      appId: cfg.qqAppId,
      appSecret: cfg.qqAppSecret,
      source: cfg.qqAppId !== '' ? 'config' : 'none',
    }
  }

  function status(): QqChannelStatus {
    const creds = resolveCreds()
    return {
      enabled: creds.enabled,
      configured: creds.appId !== '',
      connected,
      appId: creds.appId,
      detail,
      source: creds.source,
    }
  }

  function sync(): void {
    const creds = resolveCreds()
    const key = `${creds.enabled ? '1' : '0'}|${creds.appId}|${creds.appSecret}`
    const wantRun = creds.enabled && creds.appId !== '' && creds.appSecret !== ''
    if (!wantRun) {
      if (gateway !== null) {
        stopGateway()
        detail = creds.enabled ? 'missing-credentials' : 'disabled'
        log().info('QQ 通道已停用（未开启或凭据缺失）', { where: 'dasep-employee/im/qq-channel#sync' })
      } else if (detail !== 'missing-credentials' && detail !== 'disabled') {
        detail = creds.enabled ? 'missing-credentials' : 'disabled'
      }
      currentKey = key
      return
    }
    if (key === currentKey && gateway !== null) return
    stopGateway()
    currentKey = key
    detail = 'connecting'
    gateway = new QqGateway({
      appId: creds.appId,
      appSecret: creds.appSecret,
      onMessage: (msg) => routeInbound(msg),
      onStatus: (ok, why) => {
        connected = ok
        detail = ok ? 'ready' : (why ?? 'disconnected')
        log().info(`QQ 通道${ok ? '已连接' : '断开'}（${detail}）`, {
          where: 'dasep-employee/im/qq-channel#onStatus',
          appId: creds.appId,
        })
      },
    })
    log().info('QQ 通道启动中', { where: 'dasep-employee/im/qq-channel#sync', appId: creds.appId, source: creds.source })
    void gateway.start()
  }

  // ── 入站路由 ──────────────────────────────────────────────────────

  /**
   * 记「这个外部会话最近一次投给了谁」（2026-11-02，best-effort）。
   *
   * 只记非绑定命中的情形：绑定本身已经持久化，再写一行纯属浪费；而 `@名字` / 兜底 / 沿用记忆
   * 这些「临时投递」不记就等于下一条消息失忆。写失败不影响本条投递（最多下一条回落到引导文案）。
   */
  async function rememberTarget(msg: QqInboundMessage, target: Target): Promise<void> {
    if (target.matchedBy === 'binding') return
    try {
      await deps.store.setLastTarget({
        channel: 'qq',
        externalKey: msg.chatId,
        chatType: msg.chatType,
        targetKind: target.kind,
        targetId: target.id,
      })
    } catch (err) {
      log().warn('QQ 记录最近投递目标失败（下一条不 @ 时会回落到引导文案）', {
        where: 'dasep-employee/im/qq-channel#rememberTarget',
        fields: { targetKind: target.kind, error: String(err) },
      })
    }
  }

  async function routeInbound(msg: QqInboundMessage): Promise<void> {
    if (msg.messageId !== '') {
      if (handled.has(msg.messageId)) return
      handled.add(msg.messageId)
      if (handled.size > 800) {
        const first = handled.values().next()
        if (first.done !== true) handled.delete(first.value)
      }
    }
    log().info('QQ 收到外部入站消息', {
      where: 'dasep-employee/im/qq-channel#routeInbound',
      sourceId: msg.userId,
      chatType: msg.chatType,
      target: msg.chatId,
      chars: msg.text.length,
    })
    lastInbound.set(chatKey(msg.chatType, msg.chatId), { messageId: msg.messageId, at: Date.now() })
    const text = msg.text.trim()
    const cfg = getEmployeeModuleSettings().im

    // 外部真人身份：首次消息自动注册 user:<uuid>（团队聊天室发言、审计都需要合法身份）。
    let user: { dasepUserId: string; name: string }
    try {
      const wire = await deps.store.ensureUser('qq', msg.userId, msg.userName !== '' ? msg.userName : `QQ:${msg.userId.slice(0, 6)}`)
      user = { dasepUserId: wire.dasepUserId, name: wire.name }
    } catch (err) {
      log().warn(`IM 身份注册失败：${String(err)}`, { where: 'dasep-employee/im/qq-channel#routeInbound' })
      return
    }

    if (text === '') {
      await reply(msg, '这条消息没有文字内容（图片/语音暂不支持）。可以发「帮助」看怎么用。')
      return
    }
    if (/^(帮助|help|\/help|\?)$/i.test(text)) {
      await reply(msg, await helpText())
      return
    }

    const target = await resolveTarget(msg, text, cfg.qqAllowInlineRouting, cfg.qqDefaultTarget)
    if (target === null) {
      await reply(msg, `没认出要给谁。\n\n${await helpText()}`)
      return
    }

    if (target.kind === 'employee') {
      const emp = await deps.getEmployee(target.id)
      if (emp === undefined) {
        await reply(msg, `「${target.name}」已经不在了（可能被删除），请换一个人或重新绑定。`)
        return
      }
      if (emp.status !== 'active') {
        await reply(msg, `「${emp.name}」已停用，暂时不能接活。`)
        return
      }
      try {
        const result = await deps.employeeApi.chatSend(emp.id, text, {
          userId: user.dasepUserId,
          senderName: user.name,
          channel: 'qq',
          intentText: stripRoutePrefix(text, target.inlineName),
        })
        // 问候类（零模型）：直接回通用话术，不等员工回合、不登记回发路由、不烧模型。
        if (result.replyText !== undefined) {
          await reply(msg, result.replyText)
          return
        }
        // 关键：登记「这个会话的回复回发到哪个 QQ 会话」——员工回合结束时据此入 outbox。
        if (result.sessionId !== '') {
          await deps.store.setReplyRoute(result.sessionId, 'qq', msg.chatType, msg.chatId)
        }
        log().info('QQ 消息已投喂员工', {
          where: 'dasep-employee/im/qq-channel#routeInbound',
          employeeId: emp.id,
          chatType: msg.chatType,
          chars: text.length,
          matchedBy: target.matchedBy,
        })
        // 记住「这个 QQ 会话最近找的是谁」：下一条不 @ 也直接找她（2026-11-02）。
        await rememberTarget(msg, target)
      } catch (err) {
        log().warn(`投喂员工失败：${String(err)}`, { where: 'dasep-employee/im/qq-channel#routeInbound', employeeId: emp.id })
        await reply(msg, `消息没能送到「${emp.name}」：${err instanceof Error ? err.message : String(err)}`)
      }
      return
    }

    // 团队：以这位外部真人的身份在团队聊天室发言 —— 与在 dasep 里亲自发言完全同一条路
    // （@ 谁就派给谁、没 @ 就投给 Lead），所以群聊里的协作规则不需要在 QQ 侧再实现一遍。
    const team = await deps.getTeam(target.id)
    if (team === undefined) {
      await reply(msg, '这个群聊已经不在了，请重新绑定。')
      return
    }
    try {
      await deps.employeeApi.teamChatSend({
        teamId: team.id,
        senderId: user.dasepUserId,
        senderName: user.name,
        content: text,
      })
      log().info('QQ 消息已投到团队聊天室', {
        where: 'dasep-employee/im/qq-channel#routeInbound',
        teamId: team.id,
        chatType: msg.chatType,
        chars: text.length,
        matchedBy: target.matchedBy,
      })
      await rememberTarget(msg, target)
      // 团队里员工会接着在聊天室发言；团队回发 QQ 需要把「团队最新发言」拉过来，属下一版
      // （当前先保证「消息进得去、人在 dasep 里能看到、能回」）。
    } catch (err) {
      log().warn(`投喂团队失败：${String(err)}`, { where: 'dasep-employee/im/qq-channel#routeInbound', teamId: team.id })
      await reply(msg, `消息没能送到群聊「${team.name}」：${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /** 目标解析：绑定 → 前缀/@名字（可关）→ 兜底目标 → null。 */
  async function resolveTarget(
    msg: QqInboundMessage,
    text: string,
    allowInline: boolean,
    defaultTarget: string,
  ): Promise<Target | null> {
    // ① 绑定优先（残留但目标已删 → 视为未绑定，继续往下回落）
    try {
      const binding = await deps.store.getBinding('qq', msg.chatId)
      if (binding !== undefined) {
        if (binding.targetKind === 'employee') {
          const emp = await deps.getEmployee(binding.targetId)
          if (emp !== undefined) return { kind: 'employee', id: emp.id, name: emp.name, matchedBy: 'binding' }
        } else {
          const team = await deps.getTeam(binding.targetId)
          if (team !== undefined) return { kind: 'team', id: team.id, name: team.name, matchedBy: 'binding' }
        }
      }
    } catch (err) {
      log().warn(`读绑定时失败（继续按名字匹配）：${String(err)}`, { where: 'dasep-employee/im/qq-channel#resolveTarget' })
    }

    // ② 会话内前缀/@名字：`@小丽 帮我看下` / `小丽，帮我看下` → 临时改投，不改绑定
    if (allowInline) {
      try {
        const roster = (await deps.listEmployees())
          .filter((e) => e.status === 'active')
          .map((e) => ({ id: e.id, name: e.name, nickname: e.nickname ?? null }))
        const hit = parseMentions(text, roster)[0]
        if (hit !== undefined) {
          const emp = await deps.getEmployee(hit.employeeId)
          if (emp !== undefined && emp.status === 'active') {
            return { kind: 'employee', id: emp.id, name: emp.name, matchedBy: 'inline', inlineName: hit.name }
          }
        }
      } catch (err) {
        log().warn('QQ 通道取员工名单失败（按名字匹配跳过，走兜底）', { where: 'dasep-employee/im/qq-channel#resolveTarget', err: String(err) })
      }
    }

    // ③ 本会话最近一次投递目标（2026-11-02）：QQ 里 `@小丽 在不在` 之后，下一条「你擅长做什么？」
    //    没带 @ 也要接着找小丽（用户口径「这个应该记录最近一次的数字员工」）。
    //    位置刻意排在 ② 之后：本条消息 @ 了别人就立刻改投（记忆只服务「没点名」的情况），
    //    又排在 ④ 兜底之前：兜底是「从没聊过」的默认值，不该盖掉刚聊过的对象。
    try {
      const last = await deps.store.getLastTarget('qq', msg.chatId)
      if (last !== undefined) {
        if (last.targetKind === 'employee') {
          const emp = await deps.getEmployee(last.targetId)
          if (emp !== undefined && emp.status === 'active') {
            return { kind: 'employee', id: emp.id, name: emp.name, matchedBy: 'last' }
          }
        } else {
          const team = await deps.getTeam(last.targetId)
          if (team !== undefined) return { kind: 'team', id: team.id, name: team.name, matchedBy: 'last' }
        }
        // 目标已删 / 已停用：清掉这条记忆，免得每条消息都白查一次（回落兜底或引导文案）。
        await deps.store.clearLastTarget('qq', msg.chatId)
        log().warn('QQ 最近一次投递目标已不可用，已清除记忆（回落到兜底目标）', {
          where: 'dasep-employee/im/qq-channel#resolveTarget',
          fields: { targetKind: last.targetKind, targetId: last.targetId },
        })
      }
    } catch (err) {
      log().warn('QQ 读最近投递目标失败（按未记住处理）', {
        where: 'dasep-employee/im/qq-channel#resolveTarget',
        fields: { error: String(err) },
      })
    }

    // ④ 兜底目标（`employee:<uuid>` / `team:<uuid>`）
    if (defaultTarget !== '') {
      const sep = defaultTarget.indexOf(':')
      const kind = defaultTarget.slice(0, sep)
      const id = defaultTarget.slice(sep + 1)
      if (kind === 'employee') {
        const emp = await deps.getEmployee(id)
        if (emp !== undefined && emp.status === 'active') return { kind: 'employee', id: emp.id, name: emp.name, matchedBy: 'default' }
      } else if (kind === 'team') {
        const team = await deps.getTeam(id)
        if (team !== undefined) return { kind: 'team', id: team.id, name: team.name, matchedBy: 'default' }
      }
    }
    return null
  }

  /** 帮助文案：带上能直接喊的名字（比一堆设置说明有用）。 */
  async function helpText(): Promise<string> {
    const lines: string[] = ['在 QQ 里直接给数字员工派活 / 给群聊发言：']
    try {
      const emps = (await deps.listEmployees()).filter((e) => e.status === 'active').slice(0, 12)
      if (emps.length > 0) {
        lines.push('', '员工（喊名字即可）：')
        for (const e of emps) {
          lines.push(`· ${e.name}${e.nickname !== null && e.nickname !== undefined && e.nickname !== '' ? `（${e.nickname}）` : ''}`)
        }
      }
      const teams = (await deps.listTeams()).slice(0, 8)
      if (teams.length > 0) {
        lines.push('', '群聊（在 dasep「IM 绑定」页把本会话绑到某个群，或直接 @名字 找员工）：')
        for (const t of teams) lines.push(`· ${t.name}`)
      }
    } catch (err) {
      log().warn('QQ 通道取名单失败（帮助文案降级为通用说明）', { where: 'dasep-employee/im/qq-channel#helpText', err: String(err) })
    }
    lines.push(
      '',
      '用法：',
      '· 「@小丽 把昨天的销售数据整理一下」——直接派给某个员工',
      '· 一旦 @ 过某个员工，接下来不 @ 也默认还是找 TA（换人再 @ 一次即可）',
      '· 「帮助」——再看这份说明',
    )
    lines.push('', '提示：员工回复会在你发消息后的 1 小时内回给你；超过这个窗口的消息请回 dasep 查看。')
    return lines.join('\n')
  }

  /** 被动回复（带最近的 msg_id；窗口已过就只能尝试主动消息 —— 大概率被官方拒，记日志）。 */
  async function reply(msg: QqInboundMessage, text: string): Promise<void> {
    const key = chatKey(msg.chatType, msg.chatId)
    const last = lastInbound.get(key)
    const within = last !== undefined && Date.now() - last.at < REPLY_WINDOW_MS[msg.chatType]
    const ok = await sendInternal({
      chatType: msg.chatType,
      to: msg.chatId,
      text,
      msgId: within ? last.messageId : undefined,
    })
    if (!ok) {
      log().warn('QQ 回复发送失败（多半是超出被动回复窗口或主动消息额度用尽）', {
        where: 'dasep-employee/im/qq-channel#reply',
        chatType: msg.chatType,
        withinWindow: within,
      })
    }
  }

  async function sendInternal(req: { chatType: 'dm' | 'group'; to: string; text: string; msgId?: string }): Promise<boolean> {
    const gw = gateway
    if (gw === null) return false
    return gw.sendText(req)
  }

  // ── 出站（outbox 消费者调用） ──────────────────────────────────────

  async function send(req: ImOutboundRequest): Promise<boolean> {
    if (req.channel !== 'qq') return false
    if (req.text.trim() === '') return true
    const key = chatKey(req.chatType, req.to)
    const last = lastInbound.get(key)
    const within = last !== undefined && Date.now() - last.at < REPLY_WINDOW_MS[req.chatType]
    // 只在被动窗口内发：超窗的回复**不发主动消息**——官方主动消息每月仅 4 条（单聊/群聊各自），
    // 拿它去补一条普通回复，会把额度一次烧光还不一定送达。返回 false 让 outbox 继续等，
    // 超龄后由 `expireOutbox` 退役并留痕。
    if (!within) return false
    const ok = await sendInternal({ chatType: req.chatType, to: req.to, text: req.text, msgId: last.messageId })
    if (ok) {
      log().info('QQ 出站消息已发送（被动窗口内）', {
        where: 'dasep-employee/im/qq-channel#send',
        chatType: req.chatType,
        to: req.to,
        chars: req.text.length,
      })
    }
    return ok
  }

  const api: ImBridgeTransportApi = {
    send,
    selfAccountIds: () => {
      // 自己的 appId 也走同一套解析：扫码接入时配置里没有 appId，但账号仍要认得自己。
      const creds = resolveCreds()
      return creds.appId === '' ? [] : [creds.appId]
    },
  }

  // ── 团队发言镜像（员工 → QQ 群） ────────────────────────────────────
  /** 每个团队一小段缓冲：1.5 秒内多条合成一条（一个 Lead 播报 + 任务卡会连着来）。 */
  const mirrorBuf = new Map<string, { lines: string[]; timer: ReturnType<typeof setTimeout> }>()

  function flushMirror(teamId: string): void {
    const buf = mirrorBuf.get(teamId)
    mirrorBuf.delete(teamId)
    if (buf === undefined || buf.lines.length === 0) return
    void (async () => {
      try {
        // 团队 → QQ 会话的映射只有绑定表有（一个团队可以绑多个外部群，取最早的一条）。
        const bindings = (await deps.store.listBindings('qq')).filter(
          (b) => b.targetKind === 'team' && b.targetId === teamId,
        )
        const binding = bindings[0]
        if (binding === undefined) return
        await deps.store.enqueueOutbox({
          channel: 'qq',
          chatType: binding.chatType,
          externalKey: binding.externalKey,
          text: buf.lines.join('\n'),
        })
      } catch (err) {
        log().warn(`团队发言镜像入队失败：${String(err)}`, { where: 'dasep-employee/im/qq-channel#flushMirror', teamId })
      }
    })()
  }

  function mirrorTeamSay(input: { teamId: string; senderName: string; content: string }): void {
    const text = input.content.trim()
    if (text === '') return
    const line = `${input.senderName}：${text.length > 400 ? `${text.slice(0, 400)}…` : text}`
    const existing = mirrorBuf.get(input.teamId)
    if (existing !== undefined) {
      existing.lines.push(line)
      return
    }
    const timer = setTimeout(() => flushMirror(input.teamId), 1500)
    // 定时器不该拖住进程退出
    if (typeof timer === 'object' && typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref()
    }
    mirrorBuf.set(input.teamId, { lines: [line], timer })
  }

  function stopMirror(): void {
    for (const [teamId, buf] of mirrorBuf) {
      clearTimeout(buf.timer)
      mirrorBuf.delete(teamId)
    }
  }

  return {
    sync,
    stop: () => {
      stopMirror()
      stopGateway()
    },
    send,
    status,
    mirrorTeamSay,
    api,
  }
}
