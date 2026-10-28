/**
 * 助理工作台 —— IM 通道入口。
 *
 * 布局：顶部标题 + 微信 / QQ 两张连接卡片；点「连接」→ 调后端 qrStart 拿载荷：
 *   - 微信（connectMode='qr'）：渲染真实二维码（iLink 令牌），每 1.5s 轮询 qrPoll 推进
 *     pending → scanned → confirmed；确认后建立长连接，可在微信里直接对话。
 *   - QQ（connectMode='external'，S28 起）：**无自研连接**。协议/扫码归 DSH 官方插件
 *     `@tencent-connect/dsh-qqbot`（市场「插件」tab / DSH「插件」页安装 →
 *     DSH「设置→QQ 机器人」扫码）。卡片点击展示引导文案。
 * 下方「已连接」列表展示当前活动的 IM 连接，可断开。
 *
 * 边界：本页只负责「展示 + 连接引导」；微信连接后的消息收发由适配器长连接收口，经
 * 后端 setInboundHandler 接入 dasep 会话；QQ 消息经官方插件会话事件桥接（S28+）。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  ImChannelId,
  ImChannelMeta,
  ImConnection,
  ImQrPayload,
  ImQrStatus,
} from '@dasep-ai/common'
import { useImRpc } from './services/im.rpc'
import { qrToSvg } from './qr'
import styles from './assistant.module.scss'

interface WorkspaceProps {
  active?: boolean
}

export default function Assistant(props: WorkspaceProps) {
  const rpc = useImRpc()
  const [channels, setChannels] = useState<ImChannelMeta[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [qr, setQr] = useState<ImQrPayload | null>(null)
  const [qrSvg, setQrSvg] = useState<string | null>(null)
  const [qrError, setQrError] = useState<string | null>(null)
  const [connections, setConnections] = useState<ImConnection[]>([])
  const timer = useRef<ReturnType<typeof setInterval> | null>(null)

  const stopPolling = useCallback(() => {
    if (timer.current !== null) {
      clearInterval(timer.current)
      timer.current = null
    }
  }, [])

  const refreshConnections = useCallback(() => {
    rpc.connections()
      .then(setConnections)
      .catch(() => {/* 忽略：列表刷新失败不影响主流程 */})
  }, [rpc])

  const loadChannels = useCallback(() => {
    rpc.channels()
      .then(setChannels)
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
  }, [rpc])

  useEffect(() => {
    // 壳渲染工作区组件时不传 props（App.tsx ModuleWorkspace: <Comp />），
    // active 只在「明确传 false」时跳过拉取；undefined（正常壳渲染）必须加载。
    if (props.active === false) return
    loadChannels()
    refreshConnections()
    return () => stopPolling()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.active])

  const startPolling = useCallback((sessionId: string) => {
    stopPolling()
    timer.current = setInterval(async () => {
      try {
        const p = await rpc.qrPoll(sessionId)
        setQr(p)
        if (p.status === 'confirmed' || p.status === 'connected') {
          stopPolling()
          refreshConnections()
        } else if (p.status === 'expired' || p.status === 'cancelled') {
          stopPolling()
        }
      } catch (err) {
        stopPolling()
        setQrError(err instanceof Error ? err.message : String(err))
      }
    }, 1500)
  }, [rpc, stopPolling, refreshConnections])

  const openQr = async (channel: ImChannelId) => {
    setQrError(null)
    setQrSvg(null)
    setQr(null)
    try {
      const payload = await rpc.qrStart(channel)
      setQr(payload)
      if (payload.connectMode === 'qr') {
        try {
          const svg = await qrToSvg(payload.content)
          setQrSvg(svg)
        } catch (err) {
          setQrError(err instanceof Error ? err.message : String(err))
        }
        startPolling(payload.sessionId)
      }
      // external（QQ 官方插件）：不产二维码，弹窗展示引导文案（qr.hint）
    } catch (err) {
      setQrError(err instanceof Error ? err.message : String(err))
    }
  }

  const closeQr = async () => {
    stopPolling()
    if (qr) {
      try {
        await rpc.qrCancel(qr.sessionId)
      } catch {
        // 取消失败不阻断关闭。
      }
    }
    setQr(null)
    setQrSvg(null)
  }

  const disconnect = async (channel: ImChannelId) => {
    try {
      await rpc.disconnect(channel)
      refreshConnections()
    } catch {
      // 忽略
    }
  }

  if (error) {
    return <div className={styles.state}>加载失败：{error}</div>
  }
  if (channels === null) {
    return <div className={styles.state}>加载中…</div>
  }

  return (
    <div className={styles.wrap}>
      <div className={styles.header}>
        <span className={styles.title}>助理</span>
        <span className={styles.subtitle}>把微信 / QQ 接入数字员工，用户扫码即可对话</span>
      </div>

      <div className={styles.grid}>
        {channels.map((c) => (
          <div key={c.id} className={styles.card} onClick={() => void openQr(c.id)}>
            <div className={styles.hd}>
              <div className={`${styles.ic} ${c.id === 'wechat' ? styles.icWechat : styles.icQq}`}>
                {c.id === 'wechat' ? '微' : 'Q'}
              </div>
              <div className={styles.hdMain}>
                <div className={styles.name}>{c.name}</div>
                <div className={styles.meta}>{c.connectMode === 'qr' ? '扫码连接' : '插件连接'}</div>
              </div>
            </div>
            <div className={styles.ds}>{c.desc}</div>
            <div className={styles.ft}>
              <span className={styles.installs}>接入数字员工</span>
              <button
                className={styles.btn}
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  void openQr(c.id)
                }}
              >
                连接
              </button>
            </div>
          </div>
        ))}
      </div>

      {connections.length > 0 && (
        <div className={styles.connSection}>
          <div className={styles.connTitle}>已连接</div>
          {connections.map((conn) => (
            <div key={conn.channel} className={styles.connRow}>
              <span className={styles.connName}>
                {channels.find((c) => c.id === conn.channel)?.name ?? conn.channel}
              </span>
              <span className={`${styles.connState} ${styles[`state_${conn.state}`] ?? ''}`}>
                {connStateText(conn.state)}
              </span>
              {conn.accountId && <span className={styles.connAcc}>{conn.accountId}</span>}
              <button
                className={styles.connDisconnect}
                type="button"
                onClick={() => void disconnect(conn.channel)}
              >
                断开
              </button>
            </div>
          ))}
        </div>
      )}

      {qr && (
        <div className={styles.overlay} role="presentation" onClick={() => void closeQr()}>
          <div className={styles.modal} role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <div className={styles.modalHead}>
              <span className={styles.modalTitle}>
                连接 {channels.find((c) => c.id === qr.channel)?.name}
              </span>
              <button className={styles.modalClose} type="button" aria-label="关闭" onClick={() => void closeQr()}>
                ×
              </button>
            </div>

            {qr.connectMode === 'qr' ? (
              <>
                <div className={styles.qrBox}>
                  {qrSvg ? (
                    <div className={styles.qrSvg} dangerouslySetInnerHTML={{ __html: qrSvg }} />
                  ) : (
                    <div className={styles.qrFake} aria-hidden="true" />
                  )}
                </div>
                {qrError !== null && <div className={styles.qrError}>{qrError}</div>}
                <div className={styles.qrStatus}>{statusText(qr.status)}</div>
                <div className={styles.modalHint}>
                  用微信扫一扫，扫码后自动建立会话
                </div>
              </>
            ) : (
              <>
                <div className={styles.qrError}>{qrError !== null ? qrError : ''}</div>
                <div className={styles.credBlock}>
                  <div className={styles.modalHint}>
                    {qr.hint ?? 'QQ 连接由 DSH 官方插件提供：请在「市场 → 插件」安装 @tencent-connect/dsh-qqbot，装好后在「设置 → QQ 机器人」扫码连接。'}
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

function statusText(s: ImQrStatus): string {
  switch (s) {
    case 'pending':
      return '等待扫码…'
    case 'scanned':
      return '已扫码，待确认'
    case 'confirmed':
    case 'connected':
      return '已连接，可在微信中对话'
    case 'expired':
      return '二维码已过期，请重新连接'
    case 'cancelled':
      return '已取消'
  }
}

function connStateText(s: ImConnection['state']): string {
  switch (s) {
    case 'connected':
      return '已连接'
    case 'connecting':
      return '连接中'
    case 'disconnected':
      return '已断开'
    case 'error':
      return '异常'
  }
}
