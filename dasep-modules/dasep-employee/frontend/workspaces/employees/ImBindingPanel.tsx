/**
 * S25 IM 桥接绑定面板（前端组件）。
 *
 * ## 交互（对齐用户口径，2026-11-01 晚）
 * - **通道用标签选**（`.chip` / `.chipOn`）：QQ 在前、微信在后（默认 QQ）；
 * - **不填凭据、不填 channel_id**：直接出二维码，扫码即接入；
 *   · QQ：二维码由**模块后端自己**用官方 SDK（`@tencent-connect/qqbot-connector`）出
 *     （`employee/imScanStart` / `imScanState`）—— 与 DSH 官方插件 `dsh-qqbot` 完全无关，
 *     插件开着还是停着，这里都能扫码。授权结果由后端直接写进 `employeeModule.im`。
 *   · 微信：走 `dasep-im` 的 `qrStart`（契约 `IM_METHODS.qrStart`）。模块未装配时后端抛错，
 *     这里**兜成一句人话**（不把裸 RPC 异常丢给用户）。
 * - **目标可空**（页面上的「默认」）：不建立任何绑定 —— 外部消息进来时按「名字 / 昵称」
 *   匹配员工（`小丽，帮我…` → 直达小丽），匹配不到才回引导文案；
 * - 绑定列表按通道列出（「默认」档 = 该通道全部绑定），可解绑；
 * - 「高级」折叠里保留手动填会话标识 —— 给排障留一条后路；
 * - 页面底部固定「使用简要说明」（扫码 → 手机端一直「连接中」怎么排 → 机器人归属 → 沙箱名单 → 名字路由 → 帮助 → 被动窗口）。
 *
 * ## 与主程序插件的关系（**两套并存，各用各的机器人**）
 *
 * · 主程序（市场 → 插件 `dsh-qqbot`）扫码 → 消息进它自己的 agent，走「新建任务对话」；
 * · 本页扫码 → 消息进数字员工通道（员工 / 团队）。
 * 唯一红线：**同一个机器人 AppID 不能两边都收**（会双回），请各绑一个机器人。
 *
 * ## 语义（对齐 backend employee/imBindings · imBind · imUnbind）
 * 绑定 = 外部会话键（微信 from_user_id / room_id；QQ openid / channel_id）→ 员工/群聊 UUID。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { createDshRpc, type ImBindingWire, type ImChannelId } from '@dasep-ai/common'
import { openExternalInBrowser } from '../../lib/openExternal'
import type { useEmployeeRpc, ImChannelStatusWire, ImScanPhaseWire } from './services/employee.rpc'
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

/**
 * QQ 通道状态 → 人话。
 *
 * `detail` 直接来自后端（`disabled` / `missing-credentials` / `connecting` / `ready` / 断开原因），
 * 这里只翻固定值 + 两个高频官方错误码，其余原样展示 —— 与其编一句「连接异常」，不如把原因摊开。
 */
function qqStatusText(s: ImChannelStatusWire | null): string {
  if (s === null) return '状态未知（后端未装配）'
  if (!s.enabled) return '未接入'
  if (!s.configured) return '缺凭据'
  if (s.connected) return '已连接'
  if (s.detail === 'connecting') return '连接中…'
  // 100016 = AppID/Secret 不匹配（旧版把密钥字段写错时就是这条）；100007 = 机器人被封禁/未上架。
  if (s.detail.includes('100016') || s.detail.includes('invalid appid')) return '凭据无效（请重新扫码）'
  if (s.detail.includes('100007')) return '机器人不可用（未上架/被封禁）'
  // 徽标是单行，原因太长会撑破布局：截断保留前 42 字，完整信息仍在后端日志里。
  const detail = s.detail.length > 42 ? `${s.detail.slice(0, 42)}…` : s.detail
  return `未连接（${detail}）`
}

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

export function ImBindingPanel(props: ImBindingPanelProps): React.JSX.Element {
  const { rpc, target } = props
  const [channel, setChannel] = useState<ImChannelId>('qq')
  const [bindings, setBindings] = useState<ImBindingWire[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  // QQ 扫码（后端自己出码）与微信二维码串
  const [qqScan, setQqScan] = useState<ImScanPhaseWire | null>(null)
  /** 已拿到的 QQ 码（**只在 waiting 时写入，其他相位不清**，否则刚扫上就白屏）。 */
  const [qqQr, setQqQr] = useState<{ qrSvg: string; url: string } | null>(null)
  const [wxContent, setWxContent] = useState<string | null>(null)
  const [wxHint, setWxHint] = useState<string | null>(null)
  const [wxError, setWxError] = useState<string | null>(null)

  // 高级：手动填外部会话标识
  const [advOpen, setAdvOpen] = useState(false)
  const [advKey, setAdvKey] = useState('')
  const [advChatType, setAdvChatType] = useState<'dm' | 'group'>(
    target !== null && target.kind === 'team' ? 'group' : 'dm',
  )

  /** 打开外链失败时的可见提示（壳里 `target=_blank` 无效，不能再「点了没反应」）。 */
  const [qrLinkNote, setQrLinkNote] = useState<string | null>(null)

  // ── QQ 通道状态（自研通道；凭据由本页扫码直接写入 `employeeModule.im`）──────
  const [qqImStatus, setQqImStatus] = useState<ImChannelStatusWire | null>(null)

  const loadImStatus = useCallback(async (): Promise<void> => {
    try {
      setQqImStatus(await rpc.imChannelStatus())
    } catch {
      setQqImStatus(null)
    }
  }, [rpc])

  useEffect(() => {
    void loadImStatus()
  }, [loadImStatus])

  /** 手动「重新检测」：立刻让后端对齐连接（不等 60s 巡检）。 */
  const recheckImStatus = useCallback(async (): Promise<void> => {
    try {
      setQqImStatus(await rpc.imChannelSync())
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err))
    }
  }, [rpc])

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

  /** 统一落地扫码相位：`waiting` 记码（缓存不清）、`bound` 收码+回读通道状态。所有相位来源都走这里。 */
  const applyScanState = useCallback(
    (s: ImScanPhaseWire): void => {
      setQqScan(s)
      if (s.phase === 'waiting') setQqQr({ qrSvg: s.qrSvg, url: s.url })
      if (s.phase === 'bound') {
        // 接入成功后把旧码收掉：留着会让人以为还要再扫一次（要看码点「刷新二维码」）。
        setQqQr(null)
        void loadImStatus()
      }
    },
    [loadImStatus],
  )

  /**
   * `imScanStart` 后二维码是**异步渲染**的（后端 `onUrl` 回调才把相位落成 waiting），
   * start 的同步返回值只是 idle。不再用常驻轮询：这里短间隔拉几次相位（约 3s 内），
   * 拿到非 idle（waiting/failed/bound…）即止，拿不到就返回最后一次状态交给 UI 显示。
   */
  const awaitScanReady = useCallback(async (): Promise<ImScanPhaseWire> => {
    let s = await rpc.imScanState()
    for (let i = 0; i < 5 && s.phase === 'idle'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 600))
      s = await rpc.imScanState()
    }
    return s
  }, [rpc])

  /** 手动「检查扫码状态」：拉一次相位并落地（扫码后确认是否绑定成功用）。 */
  const checkScanStatus = useCallback(async (): Promise<void> => {
    try {
      applyScanState(await rpc.imScanState())
    } catch (err) {
      setQqScan({ phase: 'failed', reason: err instanceof Error ? err.message : String(err) })
    }
  }, [rpc, applyScanState])

  /**
   * QQ 通道挂载时取一次相位（idle/failed 才重新开码），离开绑定页（组件卸载）
   * 时停掉后端扫码 SDK 循环——避免「没人看页面也在后台空转 + 打日志」。
   * 不再使用 setInterval 自动轮询刷新。
   */
  useEffect(() => {
    if (channel !== 'qq') return
    let alive = true
    void (async () => {
      try {
        const s = await rpc.imScanState()
        if (!alive) return
        applyScanState(s)
        // 打开面板时没有在跑的扫码（idle / 上次 failed）→ 立刻要一张新码
        if (s.phase === 'idle' || s.phase === 'failed') {
          await rpc.imScanStart()
          const ready = await awaitScanReady()
          if (alive) applyScanState(ready)
        }
      } catch (err) {
        if (alive) setQqScan({ phase: 'failed', reason: err instanceof Error ? err.message : String(err) })
      }
    })()
    return () => {
      alive = false
      // 离开 IM 绑定页 / 切走 QQ 通道 → 停掉后端扫码 SDK 循环
      void rpc.imScanStop()
    }
  }, [channel, rpc, applyScanState, awaitScanReady])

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
        setQqQr(null)
        setQqScan({ phase: 'idle' })
        await rpc.imScanStart()
        applyScanState(await awaitScanReady())
      } else {
        await startWechat()
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  /** 解绑机器人：清凭据（后端 `imScanReset`）→ 通道停 → 再要一张新码。 */
  const unbindQq = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setNotice(null)
    try {
      setQqImStatus(await rpc.imScanReset())
      setQqQr(null)
      setQqScan({ phase: 'idle' })
      await rpc.imScanStart()
      applyScanState(await awaitScanReady())
      setNotice('已解绑 QQ 机器人，请重新扫码')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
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

  /** 二维码区内容：QQ 用后端渲染好的 SVG data URL（缓存）；微信只有串。 */
  const qrView = useMemo(() => {
    if (channel === 'qq') {
      // 有码就优先展示码：扫上之后相位会变（saving/bound），不能让码消失
      if (qqQr !== null) return { kind: 'qr' as const, svg: qqQr.qrSvg, url: qqQr.url }
      if (qqScan !== null && qqScan.phase === 'failed') {
        return { kind: 'error' as const, text: qqScan.reason }
      }
      if (qqScan !== null && qqScan.phase === 'bound') {
        return { kind: 'bound' as const, text: `已接入 QQ 机器人\nappId ${qqScan.appId}` }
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
  }, [channel, qqScan, qqQr, wxContent, wxHint, wxError])

  const targetLabel = target === null ? '默认（不绑定）' : `${KIND_LABEL[target.kind]}「${target.name}」`
  const qqConnected = qqImStatus !== null && qqImStatus.connected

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

      {/* QQ 通道状态：只读（凭据由本页扫码直接写入，不用手填 AppID/AppSecret） */}
      {channel === 'qq' && (
        <div className={styles.imStatusRow}>
          <span className={qqConnected ? styles.imCredOk : styles.imCredWait}>
            {qqStatusText(qqImStatus)}
          </span>
          <span className={styles.imStatusText}>
            QQ 通道{qqConnected ? '（本页扫码的机器人）' : ''}
          </span>
          <button
            type="button"
            className={styles.imStatusRefresh}
            title="扫码后若状态没变，点这里立刻重连"
            onClick={() => void recheckImStatus()}
          >
            重新检测
          </button>
        </div>
      )}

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
          {qrView.kind === 'qr'
            ? `用手机${channel === 'qq' ? ' QQ ' : '微信'}扫码完成连接，扫完直接在${
                channel === 'qq' ? ' QQ ' : '微信'
              }里发第一条消息即可开新会话 · `
            : ''}
          当前目标：<strong>{targetLabel}</strong>
          {channel === 'qq' && qrView.kind === 'bound' ? (
            <span className={styles.imQrOk}> · 已接入 QQ 机器人</span>
          ) : null}
          {target === null ? '（外部用户喊名字即可直达对应员工）' : ''}
        </div>
        {qrView.kind === 'qr' ? (
          <div className={styles.imQrLinkRow}>
            <a
              className={styles.imQrLink}
              href={qrView.url}
              target="_blank"
              rel="noreferrer"
              data-dasep-external="self"
              onClick={(e) => {
                // 浏览器里**不要拦**：原生 <a target="_blank"> 最稳（window.open 会被弹窗拦截）。
                // 壳（WebView2）**静默丢弃** target=_blank：一律自己接管（不再依赖有壳桥才拦），
                // 桥拿不到时 openExternalLink 会复制链接，下面还有「复制链接」按钮兜底。
                e.preventDefault()
                e.stopPropagation()
                void openExternalInBrowser(qrView.url).then((r) => {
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
                  .writeText(qrView.url)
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
          {channel === 'qq' ? (
            <button
              type="button"
              className={styles.btnGhost}
              disabled={busy}
              title="已取消自动轮询：扫码后点此刷新相位（确认是否绑定成功）"
              onClick={() => void checkScanStatus()}
            >
              检查扫码状态
            </button>
          ) : null}
          {channel === 'qq' && qqConnected ? (
            <button type="button" className={styles.btnGhost} disabled={busy} onClick={() => void unbindQq()}>
              解绑机器人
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

      {/* 使用简要说明：总是落在页面最底部，新人照这几步就能通 */}
      <div className={styles.imGuide}>
        <div className={styles.imGuideTitle}>使用简要说明</div>
        <ol className={styles.imGuideList}>
          <li>
            点上面的二维码，用手机 QQ 扫码授权 —— 这是<strong>数字员工自己的机器人</strong>，凭据会自动写入，
            不用填 AppID / AppSecret。
          </li>
          <li>
            扫完码手机上若一直转圈「连接中」，说明机器人还没连上网关：看上方的状态行原因、点一下
            「重新检测」；显示「凭据无效」就重新扫一次码。机器人连上后手机端会自动跳成功。
          </li>
          <li>
            主程序里也能扫码接一个机器人（市场 → 插件 → QQ 机器人），那条链的消息会进它自己的
            「新建任务对话」。<strong>两边请用不同的机器人</strong>：同一个 AppID 被两边同时收取会出现两份回复。
            本页的码由数字员工自己出，那个插件开着或停着都不影响扫码。
          </li>
          <li>
            首次聊天前，在 QQ 开放平台「沙箱配置 → 消息列表」里加上你自己的 QQ 号。机器人不会出现在
            好友列表，需要你主动给它发第一条消息。
          </li>
          <li>
            默认档按名字路由（如「小丽，帮我整理一下报价单」直达该员工）；要固定到某个员工或群，
            展开下面「高级：手动绑定会话」。
          </li>
          <li>
            记不清用法就在 QQ 里直接发「帮助」（也认 help / ?），机器人会回一份用法说明和当前可喊的
            员工名字。
          </li>
          <li>
            只能「你发一句 → 它回你」：单聊 60 分钟内、群聊 @机器人 5 分钟内的回复能收到；
            官方主动消息每月仅 4 条，员工主动发言推不到手机。
          </li>
        </ol>
      </div>
    </section>
  )
}
