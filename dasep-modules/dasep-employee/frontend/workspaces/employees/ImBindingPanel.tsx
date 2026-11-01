/**
 * S25 IM 桥接绑定面板（前端组件）—— 2026-10-30 按「添加员工」页口径重构。
 *
 * ## 交互（对齐用户口径）
 * - **通道用标签选**（`.chip` / `.chipOn`），不再是下拉：**QQ 在前、微信在后**（默认 QQ）；
 * - **不再手填 channel_id**：直接出二维码，扫码即连接通道；
 *   · QQ：官方插件 `@tencent-connect/dsh-qqbot` 在市场里同源挂了一组普通 HTTP 路由
 *     （见 dasep-desktop/components/market/plugins/QqBotBindDialog），`GET /qqbot/im-qqbot/bind`
 *     的 `waiting` 态带 `qrSvg`（data URL），前端轮询即得真实可扫的码；
 *     **取码口径与市场弹窗完全一致**：只在 `waiting` 时缓存，其余相位（starting / saving /
 *     bound / failed）**不清掉已拿到的码**，一直粘在页面上；长时间拿不到码则每 8s 自动刷新一次。
 *   · 微信：走 `dasep-im` 的 `qrStart`（契约 `IM_METHODS.qrStart`）。模块未装配时
 *     后端会抛错，这里**兜成一句人话**（不把裸 RPC 异常丢给用户）。
 * - **目标可空**（页面上的「默认」）：不建立任何绑定 —— 外部消息进来时按「名字 / 昵称」
 *   匹配员工（`小丽，帮我…` → 直达小丽），匹配不到才回引导文案；
 * - 绑定列表按通道列出（「默认」档 = 该通道全部绑定），可解绑；
 * - 「高级」折叠里保留手动填会话标识 —— 扫码链路尚未接通的通道（微信 / QQ 群）靠它兜底，
 *   也给排障留一条后路。
 *
 * ## 扫码之后会发生什么（与市场插件同源）
 * 扫码 = 把「机器人凭据」交给插件，之后在 QQ 里给机器人（或群里 @它）发第一条消息，
 * 插件就会**新开一个会话**跑 agent —— 也就是市场那边说的「扫码后直接开新任务对话」。
 * 会话归谁（哪个员工）本仓库没有入站传输层（`dasep-im`），故暂由「高级：手动绑定会话」
 * 落绑定；名字路由（`employee/imResolveText`）已经就绪，等入站接入即生效。
 *
 * ## 语义（对齐 backend employee/imBindings · imBind · imUnbind）
 * 绑定 = 外部会话键（微信 from_user_id / room_id；QQ openid / channel_id）→ 员工/群聊 UUID。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createDshRpc, type ImBindingWire, type ImChannelId } from '@dasep-ai/common'
import { hasShellBridge, openExternalLink } from '../../lib/openExternal'
import type { useEmployeeRpc } from './services/employee.rpc'
import styles from './employees.module.scss'

type Rpc = ReturnType<typeof useEmployeeRpc>

/** 绑定目标（null = 页面上的「默认」档：不绑定，按名字路由）。 */
export interface ImBindTarget {
  kind: 'employee' | 'team'
  id: string
  name: string
}

interface ImBindingPanelProps {
  rpc: Rpc
  /** null = 不绑定（默认档） */
  target: ImBindTarget | null
}

const KIND_LABEL: Record<'employee' | 'team', string> = { employee: '员工', team: '群聊' }

/** 通道标签（顺序即展示顺序；**QQ 在前**，与用户口径一致）。 */
const CHANNEL_TABS: Array<{ id: ImChannelId; name: string }> = [
  { id: 'qq', name: 'QQ' },
  { id: 'wechat', name: '微信' },
]

/**
 * `dasep-im` 的二维码会话启动方法（= IM_METHODS.qrStart）。
 * 这里写裸串而不 import 常量：模块前端对 `@dasep-ai/common` 的**值**导入要同步维护
 * `dasep-desktop/src/keepExportsAtRuntime.ts`，为一个字符串多背一条运行时导出不划算。
 */
const IM_QR_START = 'dasep-im/im/qrStart'

// ── QQ 官方插件绑定协议（与 dsh-qqbot dist/shared/bind-protocol 对齐）───────────
const QQ_BASE = '/qqbot/im-qqbot'

type QqBindState =
  | { phase: 'starting'; expired?: boolean }
  | { phase: 'waiting'; url: string; qrSvg?: string; issuedAt: number; expired?: boolean }
  | { phase: 'saving' }
  | { phase: 'failed'; reason: string }
  | { phase: 'bound'; appId: string }

async function fetchQqState(): Promise<QqBindState> {
  const res = await fetch(`${QQ_BASE}/bind`, { cache: 'no-store' })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return (await res.json()) as QqBindState
}

async function postQq(path: string): Promise<void> {
  const res = await fetch(`${QQ_BASE}${path}`, { method: 'POST' })
  if (res.ok) return
  let msg = `HTTP ${res.status}`
  try {
    const body = (await res.json()) as { error?: string }
    if (typeof body.error === 'string' && body.error !== '') msg = body.error
  } catch {
    /* 非 JSON 响应保留默认文案 */
  }
  throw new Error(msg)
}

export function ImBindingPanel(props: ImBindingPanelProps): React.JSX.Element {
  const { rpc, target } = props
  const [channel, setChannel] = useState<ImChannelId>('qq')
  const [bindings, setBindings] = useState<ImBindingWire[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  // 二维码：QQ 走插件，微信走 im 的 qrStart
  const [qq, setQq] = useState<QqBindState | null>(null)
  /** 已拿到的 QQ 码（**只在 waiting 时写入，其他相位不清**，同市场弹窗口径）。 */
  const [qqQr, setQqQr] = useState<{ qrSvg?: string; url?: string } | null>(null)
  const [qqError, setQqError] = useState<string | null>(null)
  const [wxContent, setWxContent] = useState<string | null>(null)
  const [wxHint, setWxHint] = useState<string | null>(null)
  const [wxError, setWxError] = useState<string | null>(null)
  const qqTimer = useRef<ReturnType<typeof setInterval> | null>(null)
  /** 一直拿不到码时自动换码的节流时间戳（8s），避免轮询里疯狂 refresh。 */
  const lastAutoRefresh = useRef(0)

  // 高级：手动填外部会话标识
  const [advOpen, setAdvOpen] = useState(false)
  const [advKey, setAdvKey] = useState('')
  const [advChatType, setAdvChatType] = useState<'dm' | 'group'>(
    target !== null && target.kind === 'team' ? 'group' : 'dm',
  )

  // 默认档「试一句话」：预演外部消息会落到谁（复用 backend imResolveText）
  /** 打开外链失败时的可见提示（壳里 `target=_blank` 无效，不能再「点了没反应」）。 */
  const [qrLinkNote, setQrLinkNote] = useState<string | null>(null)
  const [probe, setProbe] = useState('')
  const [probeBusy, setProbeBusy] = useState(false)
  const [probeOut, setProbeOut] = useState<string | null>(null)

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const all = await rpc.imBindings()
      // 默认档 = 该通道全量；选了目标 = 只看它自己的绑定
      setBindings(
        all.filter(
          (b) =>
            b.channel === channel &&
            (target === null || (b.targetKind === target.kind && b.targetId === target.id)),
        ),
      )
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [rpc, channel, target])

  useEffect(() => {
    void refresh()
  }, [refresh])

  // ── 微信：向 im 模块要二维码串 ───────────────────────────────────────────────
  const startWechat = useCallback(async (): Promise<void> => {
    setWxError(null)
    setWxContent(null)
    setWxHint(null)
    try {
      const payload = await createDshRpc().call<{ content: string; hint?: string }>(IM_QR_START, {
        args: { channel: 'wechat' },
      })
      setWxContent(payload.content)
      setWxHint(payload.hint ?? null)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const missing =
        msg.includes('未注册') ||
        msg.includes('Not Found') ||
        msg.includes('404') ||
        msg.includes('未装配') ||
        msg.includes('not registered')
      setWxError(missing ? '微信通道（dasep-im 模块）未启用：装好模块后这里直接出扫码码' : msg)
    }
  }, [])

  /**
   * 拉一次 QQ 绑定状态。
   * 码的缓存口径照抄市场弹窗：`waiting` 有码就写入；**其他相位不清**（否则刚扫上就白屏）；
   * 连续拿不到码时每 8s 自动 refresh 换一张新码。
   */
  const pollQq = useCallback(async (): Promise<void> => {
    try {
      const state = await fetchQqState()
      setQq(state)
      setQqError(null)
      if (state.phase === 'waiting' && (state.qrSvg !== undefined || state.url !== '')) {
        setQqQr((prev) =>
          prev !== null && prev.qrSvg === state.qrSvg && prev.url === state.url
            ? prev
            : { qrSvg: state.qrSvg, url: state.url },
        )
        // 未过期 → 到此为止；已过期（插件 2026-10-30 起过期即停）→ 落到下方自动换码。
        // 本面板只在挂载（用户开着绑定区）时轮询，天然满足「打开时才刷新」。
        if (state.expired !== true) return
      }
      if (Date.now() - lastAutoRefresh.current > 8000) {
        lastAutoRefresh.current = Date.now()
        try {
          await postQq('/bind/refresh')
        } catch {
          /* refresh 失败留给下一次轮询 / 手动刷新，不放大成硬错误 */
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const notLoaded = msg.includes('404') || msg.includes('HTTP 5')
      setQqError(
        notLoaded
          ? 'QQ 官方插件未激活：DSH 没把 @tencent-connect/dsh-qqbot 装进当前 profile「dasep」的 bundle 列表，重启 DSH 后二维码才会出来'
          : msg,
      )
    }
  }, [])

  useEffect(() => {
    if (channel !== 'qq') {
      if (qqTimer.current !== null) {
        clearInterval(qqTimer.current)
        qqTimer.current = null
      }
      return
    }
    void pollQq()
    qqTimer.current = setInterval(() => void pollQq(), 1500)
    return () => {
      if (qqTimer.current !== null) {
        clearInterval(qqTimer.current)
        qqTimer.current = null
      }
    }
  }, [channel, pollQq])

  // 切到微信且还没有码/错 → 自动拉一张
  useEffect(() => {
    if (channel === 'wechat' && wxContent === null && wxError === null) void startWechat()
  }, [channel, wxContent, wxError, startWechat])

  const refreshQr = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setNotice(null)
    try {
      if (channel === 'qq') {
        lastAutoRefresh.current = 0
        await postQq('/bind/refresh')
        await pollQq()
      } else {
        await startWechat()
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const unbindQq = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setNotice(null)
    try {
      await postQq('/bind/unbind')
      setNotice('已解绑 QQ 机器人，请重新扫码')
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (!msg.includes('未绑定')) setError(msg)
    } finally {
      // 解绑后主动换一张新码（不清缓存则用户永远看到旧码）
      setQqQr(null)
      lastAutoRefresh.current = 0
      await pollQq()
      setBusy(false)
    }
  }

  /** 新建绑定（高级）：通道 + 会话形态 + 外部会话键 → 当前目标。 */
  const bind = async (): Promise<void> => {
    if (target === null) return
    if (advKey.trim() === '') {
      setError('会话标识不能为空（私聊填对端用户 id；群聊填群标识）')
      return
    }
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const input = {
        channel,
        externalKey: advKey.trim(),
        chatType: advChatType,
        targetKind: target.kind,
        targetId: target.id,
      } as const
      try {
        await rpc.imBind(input)
      } catch (err) {
        // A5：后端默认拒绝「静默改指」（同 key 已绑别的目标 = 零成本劫持）。
        // 这里把决定权交给人：确认接管才带 takeover 重试，取消就保持原绑定不动。
        const msg = err instanceof Error ? err.message : String(err)
        if (!msg.includes('显式确认接管')) throw err
        if (!window.confirm(`${msg}\n\n确定接管这条绑定？接管后发给该会话的消息会转给新目标。`)) {
          setNotice('已取消：原绑定保持不变。')
          return
        }
        await rpc.imBind({ ...input, takeover: true })
      }
      setAdvKey('')
      setNotice(
        `已绑定：${channel === 'wechat' ? '微信' : 'QQ'}（${advChatType === 'dm' ? '私聊' : '群聊'}）→ ${KIND_LABEL[target.kind]}「${target.name}」`,
      )
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const unbind = async (id: string): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await rpc.imUnbind(id)
      setNotice('已解绑（外部消息将回到引导文案）')
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  /** 默认档预演：这句话进来会交给谁（绑定优先 → 名字/昵称匹配）。 */
  const runProbe = async (): Promise<void> => {
    if (probe.trim() === '') return
    setProbeBusy(true)
    setProbeOut(null)
    try {
      const hit = await rpc.imResolveText({ channel, text: probe.trim() })
      setProbeOut(
        hit === null
          ? '没人接：没有名字/昵称命中，外部用户会收到引导文案'
          : `→ 交给${KIND_LABEL[hit.kind]}「${hit.name}」${hit.matchedBy === 'binding' ? '（按绑定）' : '（按名字匹配）'}`,
      )
    } catch (err) {
      setProbeOut(err instanceof Error ? err.message : String(err))
    } finally {
      setProbeBusy(false)
    }
  }

  /** 二维码区内容：QQ 用插件给的 qrSvg（缓存）；微信只有串（无渲染器时给可复制的原文）。 */
  const qrView = useMemo(() => {
    if (channel === 'qq') {
      // 有码就优先展示码：扫上之后相位会变（saving/bound），不能让码消失
      if (qqQr !== null && (qqQr.qrSvg !== undefined || qqQr.url !== undefined)) {
        return { kind: 'qr' as const, svg: qqQr.qrSvg, url: qqQr.url }
      }
      if (qqError !== null) return { kind: 'error' as const, text: qqError }
      if (qq !== null && qq.phase === 'bound') {
        return { kind: 'bound' as const, text: `已连接 QQ 机器人\nappId ${qq.appId}` }
      }
      return { kind: 'loading' as const, text: '正在请求二维码…' }
    }
    if (wxError !== null) return { kind: 'error' as const, text: wxError }
    if (wxContent === null) return { kind: 'loading' as const, text: '正在请求二维码…' }
    return {
      kind: 'wxText' as const,
      text: wxHint ?? '微信通道已就绪（二维码串需由 dasep-im 渲染）',
      content: wxContent,
    }
  }, [channel, qq, qqQr, qqError, wxContent, wxHint, wxError])

  const targetLabel = target === null ? '默认（不绑定）' : `${KIND_LABEL[target.kind]}「${target.name}」`

  return (
    <section className={styles.imSection}>
      {/* 通道：标签式（与上面的目标下拉拉开距离） */}
      <div className={`${styles.dialogLabel} ${styles.imChannel}`}>
        通道（点选；二维码扫码即连接该通道）
        <div className={styles.chipRow}>
          {CHANNEL_TABS.map((c) => (
            <button
              key={c.id}
              type="button"
              className={c.id === channel ? styles.chipOn : styles.chip}
              aria-pressed={c.id === channel}
              onClick={() => {
                setChannel(c.id)
                setNotice(null)
                setError(null)
              }}
            >
              {c.name}
            </button>
          ))}
        </div>
      </div>

      {/* 二维码 */}
      <div className={styles.imQrCard}>
        <div className={styles.imQrFrame}>
          {qrView.kind === 'qr' && qrView.svg !== undefined ? (
            <img src={qrView.svg} alt={`${channel === 'qq' ? 'QQ' : '微信'} 绑定二维码`} />
          ) : (
            <span className={styles.imQrPlaceholder}>{qrView.text}</span>
          )}
        </div>
        <div className={styles.imQrHint}>
          {qrView.kind === 'qr'
            ? `用手机${channel === 'qq' ? ' QQ ' : '微信'}扫码完成连接，扫完直接在${
                channel === 'qq' ? ' QQ ' : '微信'
              }里发第一条消息即可开新会话 · `
            : ''}
          当前目标：<strong>{targetLabel}</strong>
          {channel === 'qq' && qq !== null && qq.phase === 'bound' ? (
            <span className={styles.imQrOk}> · 已连接 QQ 机器人</span>
          ) : null}
          {target === null ? '（外部用户喊名字即可直达对应员工）' : ''}
        </div>
        {qrView.kind === 'qr' && qrView.url !== undefined && qrView.url !== '' ? (
          <div className={styles.imQrLinkRow}>
            <a
              className={styles.imQrLink}
              href={qrView.url}
              target="_blank"
              rel="noreferrer"
              data-dasep-external="self"
              onClick={(e) => {
                // 浏览器里**不要拦**：原生 <a target="_blank"> 最稳（window.open 会被弹窗拦截）。
                if (!hasShellBridge()) return
                // 壳（WebView2）不吃 target=_blank，显式交给系统浏览器。
                e.preventDefault()
                e.stopPropagation()
                void openExternalLink(qrView.url as string).then((r) => {
                  setQrLinkNote(
                    r === 'opened'
                      ? null
                      : r === 'copied'
                        ? '已复制扫码链接，粘贴到浏览器打开即可'
                        : '打开失败：请手动复制链接',
                  )
                })
              }}
            >
              二维码显示异常？点此用浏览器打开扫码
            </a>
            <button
              type="button"
              className={styles.imQrCopy}
              onClick={() => {
                void navigator.clipboard
                  .writeText(qrView.url as string)
                  .then(() => setQrLinkNote('链接已复制，粘贴到浏览器地址栏打开'))
                  .catch(() => setQrLinkNote('复制失败：请手动选中上面的链接复制'))
              }}
            >
              复制链接
            </button>
          </div>
        ) : null}
        {qrLinkNote !== null ? <div className={styles.imQrLinkNote}>{qrLinkNote}</div> : null}
        {qrView.kind === 'wxText' ? <code className={styles.imQrRaw}>{qrView.content}</code> : null}
        <div className={styles.imQrActions}>
          <button type="button" className={styles.btnGhost} disabled={busy} onClick={() => void refreshQr()}>
            {busy ? '处理中…' : '刷新二维码'}
          </button>
          {channel === 'qq' && qq !== null && qq.phase === 'bound' ? (
            <button type="button" className={styles.btnGhost} disabled={busy} onClick={() => void unbindQq()}>
              解绑通道
            </button>
          ) : null}
        </div>
      </div>

      {/* 已绑定 */}
      <div className={styles.wizardSectionTitle}>已绑定会话（{bindings.length}）</div>
      {bindings.length === 0 ? (
        <div className={styles.imHint}>暂无绑定：外部用户私聊 / 群聊该机器人时会收到引导文案。</div>
      ) : (
        <div className={styles.imBindList}>
          {bindings.map((b) => (
            <div key={b.id} className={styles.imBindRow}>
              <span className={styles.imBindName}>
                {KIND_LABEL[b.targetKind]} ·{' '}
                {target !== null && b.targetId === target.id ? target.name : b.targetId.slice(0, 8)}
              </span>
              <span className={styles.imBindType}>{b.chatType === 'dm' ? '私聊' : '群聊'}</span>
              <code className={styles.imBindKey}>{b.externalKey}</code>
              <button type="button" className={styles.chip} disabled={busy} onClick={() => void unbind(b.id)}>
                解绑
              </button>
            </div>
          ))}
        </div>
      )}

      {/* 默认档：试一句话，看外部消息会落到谁 */}
      {target === null ? (
        <div className={styles.imProbe}>
          <div className={styles.wizardSectionTitle}>试一句话（默认档按名字路由）</div>
          <div className={styles.imProbeRow}>
            <input
              className={styles.dialogInput}
              value={probe}
              placeholder="如：小丽，帮我整理一下报价单"
              onChange={(e) => setProbe(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void runProbe()
              }}
            />
            <button type="button" className={styles.btnGhost} disabled={probeBusy || probe.trim() === ''} onClick={() => void runProbe()}>
              {probeBusy ? '解析中…' : '试一下'}
            </button>
          </div>
          {probeOut !== null ? <div className={styles.imProbeOut}>{probeOut}</div> : null}
        </div>
      ) : null}

      {/* 高级：手动绑（扫码链路未通时兜底） */}
      {target !== null ? (
        <div className={styles.imAdv}>
          <button type="button" className={styles.imAdvToggle} onClick={() => setAdvOpen(!advOpen)}>
            {advOpen ? '收起' : '高级：手动绑定会话'}
          </button>
          {advOpen ? (
            <div className={styles.imAdvBody}>
              <div className={styles.wizardRow}>
                <label className={styles.dialogLabel}>
                  会话形态
                  <select
                    className={styles.dialogInput}
                    value={advChatType}
                    onChange={(e) => setAdvChatType(e.target.value as 'dm' | 'group')}
                  >
                    <option value="dm">私聊</option>
                    <option value="group">群聊</option>
                  </select>
                </label>
                <label className={styles.dialogLabel}>
                  会话标识（私聊=对端用户 id；群聊=群标识）
                  <input
                    className={styles.dialogInput}
                    value={advKey}
                    placeholder={advChatType === 'dm' ? '对端用户 id' : '群标识（room_id / channel_id）'}
                    onChange={(e) => setAdvKey(e.target.value)}
                  />
                </label>
              </div>
              <div className={styles.imAdvActions}>
                <button type="button" className={styles.btnPrimary} disabled={busy} onClick={() => void bind()}>
                  绑定到{targetLabel}
                </button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {notice !== null ? <div className={styles.imOk}>{notice}</div> : null}
      {error !== null ? <div className={styles.imErr}>{error}</div> : null}
    </section>
  )
}
