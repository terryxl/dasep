/**
 * S25 IM 桥接绑定面板（前端组件）—— 在员工/团队详情展示 IM 绑定管理。
 *
 * 语义（对齐 backend employee/imBindings · imBind · imUnbind）：
 *   - 绑定 = 外部会话键（微信 from_user_id / room_id；QQ openid / channel_id）→ 员工/团队 UUID；
 *   - 微信：iLink 二维码扫码后**私聊**绑定员工（externalKey = 对端微信用户 id，需从微信端获取）；
 *   - QQ：官方 Bot v2 接入后**群聊**绑定团队（externalKey = 群 channel_id，机器人入群后可从
 *     群事件获取；本面板支持手动填群号对应的 channel_id）。
 * 解绑后外部消息回到「无绑定引导文案」，不会路由到员工/团队。
 */
import { useCallback, useEffect, useState } from 'react'
import type { ImBindingWire } from '@dasep-ai/common'
import type { useEmployeeRpc } from './services/employee.rpc'

type Rpc = ReturnType<typeof useEmployeeRpc>

interface ImBindingPanelProps {
  rpc: Rpc
  targetKind: 'employee' | 'team'
  targetId: string
  targetName: string
}

const label = (kind: 'employee' | 'team'): string => (kind === 'employee' ? '员工' : '团队')

export function ImBindingPanel(props: ImBindingPanelProps): React.JSX.Element {
  const { rpc, targetKind, targetId, targetName } = props
  const [bindings, setBindings] = useState<ImBindingWire[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  // 新增绑定表单
  const [channel, setChannel] = useState<'wechat' | 'qq'>('wechat')
  const [chatType, setChatType] = useState<'dm' | 'group'>(targetKind === 'employee' ? 'dm' : 'group')
  const [externalKey, setExternalKey] = useState('')

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const all = await rpc.imBindings()
      setBindings(all.filter((b) => b.targetKind === targetKind && b.targetId === targetId))
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [rpc, targetKind, targetId])

  useEffect(() => {
    void refresh()
  }, [refresh])

  /** 新建绑定：通道 + 会话形态 + 外部会话键 → 当前员工/团队。 */
  const bind = async (): Promise<void> => {
    if (externalKey.trim() === '') {
      setError('外部会话键不能为空（私聊填对端用户 id；群聊填群标识）')
      return
    }
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await rpc.imBind({ channel, externalKey: externalKey.trim(), chatType, targetKind, targetId })
      setExternalKey('')
      setNotice(`已绑定：${channel}（${chatType === 'dm' ? '私聊' : '群聊'}）→ ${label(targetKind)}「${targetName}」`)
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

  const style: Record<string, React.CSSProperties> = {
    box: { border: '1px solid #d9d9d9', borderRadius: '10px', padding: '10px 12px', marginTop: '4px' },
    row: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', marginBottom: '8px' },
    sel: { padding: '4px 8px', borderRadius: '8px', border: '1px solid #c8c8c8', background: '#fff', fontSize: '13px' },
    input: { padding: '4px 8px', borderRadius: '8px', border: '1px solid #c8c8c8', background: '#fff', fontSize: '13px', minWidth: '180px' },
    btn: { padding: '5px 12px', borderRadius: '999px', border: '1px solid #333', background: '#111', color: '#fff', fontSize: '12px', cursor: 'pointer' },
    btnGhost: { padding: '4px 10px', borderRadius: '999px', border: '1px solid #ccc', background: '#fff', color: '#333', fontSize: '12px', cursor: 'pointer' },
    item: { display: 'flex', gap: '8px', alignItems: 'center', fontSize: '13px', padding: '4px 0', borderBottom: '1px dashed #eee' },
    err: { color: '#b3261e', fontSize: '12px', marginTop: '6px' },
    ok: { color: '#1a7f37', fontSize: '12px', marginTop: '6px' },
    hint: { color: '#666', fontSize: '12px', marginTop: '4px', lineHeight: 1.5 },
    empty: { color: '#888', fontSize: '12px', padding: '4px 0' },
  }

  return (
    <div style={style.box}>
      <div style={{ fontSize: '13px', fontWeight: 600, marginBottom: '6px' }}>
        IM 绑定（S25）—— 外部微信 / QQ 会话路由到{label(targetKind)}「{targetName}」
      </div>
      {bindings.length === 0 ? (
        <div style={style.empty}>暂无绑定：外部用户私聊 / 群聊该机器人时会收到引导文案。</div>
      ) : (
        <div>
          {bindings.map((b) => (
            <div key={b.id} style={style.item}>
              <span style={{ width: '34px' }}>{b.channel === 'wechat' ? '微信' : 'QQ'}</span>
              <span style={{ width: '46px', color: '#666' }}>{b.chatType === 'dm' ? '私聊' : '群聊'}</span>
              <code style={{ flex: 1, fontSize: '12px', wordBreak: 'break-all' }}>{b.externalKey}</code>
              <button style={style.btnGhost} type="button" disabled={busy} onClick={() => void unbind(b.id)}>解绑</button>
            </div>
          ))}
        </div>
      )}
      <div style={{ ...style.row, marginTop: '8px' }}>
        <select style={style.sel} value={channel} onChange={(e) => setChannel(e.target.value as 'wechat' | 'qq')}>
          <option value="wechat">微信</option>
          <option value="qq">QQ</option>
        </select>
        <select
          style={style.sel}
          value={chatType}
          onChange={(e) => setChatType(e.target.value as 'dm' | 'group')}
        >
          <option value="dm">私聊</option>
          <option value="group">群聊</option>
        </select>
        <input
          style={style.input}
          value={externalKey}
          placeholder={chatType === 'dm' ? '对端用户 id（微信 openid / QQ openid）' : '群标识（QQ channel_id）'}
          onChange={(e) => setExternalKey(e.target.value)}
        />
        <button style={style.btn} type="button" disabled={busy} onClick={() => void bind()}>绑定</button>
      </div>
      <div style={style.hint}>
        微信扫码后仅私聊；QQ 接入后私聊与群聊均支持。绑定关系落库（dasep_im_binding），解绑后外部消息回到引导。
      </div>
      {notice !== null && <div style={style.ok}>{notice}</div>}
      {error !== null && <div style={style.err}>{error}</div>}
    </div>
  )
}
