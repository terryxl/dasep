/**
 * S25 IM 桥接绑定面板（前端组件）—— 2026-10-30 按「添加员工」页口径重构。
 *
 * ## 交互（对齐用户口径）
 * - **通道用标签选**（`.chip` / `.chipOn`），不再是下拉：微信 / QQ 两枚；
 * - **不再手填 channel_id**：直接出二维码，扫码即连接通道；
 *   · QQ：官方插件 `@tencent-connect/dsh-qqbot` 在市场里同源挂了一组普通 HTTP 路由
 *     （见 dasep-desktop/components/market/plugins/QqBotBindDialog），`GET /qqbot/im-qqbot/bind`
 *     的 `waiting` 态带 `qrSvg`（data URL），前端轮询即得真实可扫的码；
 *   · 微信：走 `dasep-im` 的 `qrStart`（契约 `IM_METHODS.qrStart`）。模块未装配时
 *     后端会抛错，这里**兜成一句人话**（不把裸 RPC 异常丢给用户）。
 * - **目标可空**（页面上的「默认」）：不建立任何绑定 —— 外部消息进来时按「名字 / 昵称」
 *   匹配员工（`小丽，帮我…` → 直达小丽），匹配不到才回引导文案；
 * - 绑定列表按通道列出（「默认」档 = 该通道全部绑定），可解绑；
 * - 「高级」折叠里保留手动填会话标识 —— 扫码链路尚未接通的通道（微信 / QQ 群）靠它兜底，
 *   也给排障留一条后路。
 *
 * ## 语义（对齐 backend employee/imBindings · imBind · imUnbind）
 * 绑定 = 外部会话键（微信 from_user_id / room_id；QQ openid / channel_id）→ 员工/团队 UUID。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createDshRpc, type ImBindingWire, type ImChannelId } from '@dasep-ai/common'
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

const KIND_LABEL: Record<'employee' | 'team', string> = { employee: '员工', team: '团队' }

/** 通道标签（顺序即展示顺序；微信在前）。 */
const CHANNEL_TABS: Array<{ id: ImChannelId; name: string }> = [
  { id: 'wechat', name: '微信' },
  { id: 'qq', name: 'QQ' },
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
  | { phase: 'starting' }
  | { phase: 'waiting'; url: string; qrSvg?: string; issuedAt: number }
  | { phase: 'saving' }
  | { phase: 'failed'; reason: string }
  | { phase: 'bound'; appId: string }

async function fetchQqState(): Promise<QqBindState> {
  const res = await fetch(`${QQ_BASE}/bind`, { cache: 'no-store' })
  if (!res.ok) throw new Error(`QQ 插件响应异常（HTTP ${res.status}）`)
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
  const [channel, setChannel] = useState<ImChannelId>('wechat')
  const [bindings, setBindings] = useState<ImBindingWire[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  // 二维码：QQ 走插件，微信走 im 的 qrStart
  const [qq, setQq] = useState<QqBindState | null>(null)
  const [qqError, setQqError] = useState<string | null>(null)
  const [wxContent, setWxContent] = useState<string | null>(null)
  const [wxHint, setWxHint] = useState<string | null>(null)
  const [wxError, setWxError] = useState<string | null>(null)
  const qqTimer = useRef<ReturnType<typeof setInterval> | null>(null)

  // 高级：手动填外部会话标识
  const [advOpen, setAdvOpen] = useState(false)
  const [advKey, setAdvKey] = useState('')
  const [advChatType, setAdvChatType] = useState<'dm' | 'group'>(
    target !== null && target.kind === 'team' ? 'group' : 'dm',
  )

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

  // ── QQ：轮询插件绑定状态（1.5s，仅在选中 QQ 时跑）─────────────────────────────
  const pollQq = useCallback(async (): Promise<void> => {
    try {
      const state = await fetchQqState()
      setQq(state)
      setQqError(null)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setQqError(
        msg.includes('HTTP 404') || msg.includes('HTTP 5')
          ? 'QQ 官方插件（@tencent-connect/dsh-qqbot）未安装或未启用'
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
      await rpc.imBind({
        channel,
        externalKey: advKey.trim(),
        chatType: advChatType,
        targetKind: target.kind,
        targetId: target.id,
      })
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

  /** 二维码区内容：QQ 用插件给的 qrSvg；微信只有串（无渲染器时给可复制的原文）。 */
  const qrView = useMemo(() => {
    if (channel === 'qq') {
      if (qqError !== null) return { kind: 'error' as const, text: qqError }
      if (qq === null) return { kind: 'loading' as const, text: '正在请求二维码…' }
      if (qq.phase === 'bound') {
        return { kind: 'bound' as const, text: `已连接 QQ 机器人\nappId ${qq.appId}` }
      }
      if (qq.phase === 'waiting' && qq.qrSvg !== undefined) {
        return { kind: 'qr' as const, svg: qq.qrSvg }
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
  }, [channel, qq, qqError, wxContent, wxHint, wxError])

  const targetLabel = target === null ? '默认（不绑定）' : `${KIND_LABEL[target.kind]}「${target.name}」`

  return (
    <section className={styles.imSection}>
      {/* 通道：标签式 */}
      <div className={styles.dialogLabel}>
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
          {qrView.kind === 'qr' ? (
            <img src={qrView.svg} alt={`${channel === 'qq' ? 'QQ' : '微信'} 绑定二维码`} />
          ) : (
            <span className={styles.imQrPlaceholder}>{qrView.text}</span>
          )}
        </div>
        <div className={styles.imQrHint}>
          {qrView.kind === 'qr' ? `用手机${channel === 'qq' ? ' QQ ' : '微信'}扫码完成连接 · ` : ''}
          当前目标：<strong>{targetLabel}</strong>
          {target === null ? '（外部用户喊名字即可直达对应员工）' : ''}
        </div>
        {qrView.kind === 'wxText' ? (
          <code className={styles.imQrRaw}>{qrView.content}</code>
        ) : null}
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
