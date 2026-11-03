/**
 * PermissionPicker —— Composer 工具条「权限档位」按钮上方的三选一浮层。
 *
 * 三档对应 DSH sandbox mode（vendor sandbox-policy），也是 permission-presets
 * 里配置好的同名预设；**描述文案按 `config/permission-matrix.json` 的三档能力边界写**
 * （文案只解释行为，判定不在这里——判定在 DSH 进程的 dasep-skill-guard）：
 *   - read-only          只读：禁写文件、禁跑命令、禁联网抓取
 *   - workspace-write    工作空间写入：区内直接写；越界写、危险/联网命令、受保护配置需确认
 *   - danger-full-access 完全访问：不限文件与命令；仅受保护配置仍需确认
 *
 * 写档走 `commands/execute(agentId, '/permission <preset>')`（不发模型）；
 * 读档由调用方（useSessionPermission）注入 current。定位与关闭复用
 * WorkspacePicker 同一套 portal + fixed + 点外部/Esc 关闭。
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import styles from '../../styles/permission-picker.module.scss'
import { getDefaultLogger } from '@dasep-ai/common'
import { errorFields } from '../../services/log.ts'
const log = getDefaultLogger("dasep-ui.permission-picker")

export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'

/** 档位的风险色调：只读=品牌蓝（不传）、工作空间写入=琥珀黄、完全访问=红。 */
type Tone = 'warn' | 'danger'

interface Option {
  value: SandboxMode
  name: string
  desc: string
  tone?: Tone
}

const OPTIONS: readonly Option[] = [
  {
    value: 'read-only',
    name: '只读模式',
    desc: '仅可查看与对话，禁止写入/修改本地文件、禁止执行命令与联网抓取。',
  },
  {
    value: 'workspace-write',
    name: '工作空间写入',
    desc: '当前工作目录内可直接读写；越界写入、危险或联网命令、联网抓取与受保护配置需你确认。',
    tone: 'warn',
  },
  {
    value: 'danger-full-access',
    name: '完全访问',
    desc: '不限制文件修改与命令执行（自行承担风险）；仅 dasep 自身配置等受保护路径仍需确认。',
    tone: 'danger',
  },
]

interface Props {
  /** 锚点按钮（权限档位按钮），浮层定位于其正上方。 */
  anchor: HTMLElement | null
  /** 当前生效档位：命中项高亮单选。 */
  current: SandboxMode | null
  zIndex?: number
  onClose: () => void
  onSelect: (mode: SandboxMode) => void
}

export default function PermissionPicker({ anchor, current, zIndex, onClose, onSelect }: Props) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left?: number; right?: number; bottom: number } | null>(null)

  // 定位：锚点按钮正上方 8px，左缘贴按钮左缘（向右展开）。
  useLayoutEffect(() => {
    if (!anchor) return
    const update = () => {
      const r = anchor.getBoundingClientRect()
      // 浮层宽 320px，若按钮靠近右缘则改右缘贴按钮、向左展开，避免顶出视口
      const left = r.left
      if (left + 320 > window.innerWidth - 8) {
        setPos({ right: window.innerWidth - r.right, bottom: window.innerHeight - r.top + 8 })
      } else {
        setPos({ left, bottom: window.innerHeight - r.top + 8 })
      }
    }
    update()
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
    }
  }, [anchor])

  // 点击面板与锚点以外的区域关闭；Esc 也关闭。
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node
      if (ref.current?.contains(t) || anchor?.contains(t)) return
      onClose()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [onClose, anchor])

  if (!pos) return null

  return createPortal(
    <div
      className={styles.panel}
      ref={ref}
      style={{
        position: 'fixed',
        left: pos.left,
        right: pos.right,
        bottom: pos.bottom,
        zIndex: zIndex ?? 200,
      }}
    >
      <div className={styles.intro}>选择本会话的操作权限范围。</div>
      <div className={styles.list}>
        {OPTIONS.map((o) => (
          <div
            key={o.value}
            className={`${styles.option} ${current === o.value ? styles.optionActive : ''} ${
              o.tone === 'warn' ? styles.warn : o.tone === 'danger' ? styles.danger : ''
            }`}
            onMouseDown={(e) => {
              // 抢在 document 的「点外部关闭」之前选中，并阻止冒泡，避免被那层监听器误关。
              e.preventDefault()
              e.stopPropagation()
              log.info("用户切换权限档", { op: "select-permission", where: "components/chat/PermissionPicker.tsx#optionClick", fields: { mode: o.value } });
              onSelect(o.value)
            }}
          >
            <span className={styles.radio} />
            <span className={styles.body}>
              <span className={styles.name}>{o.name}</span>
              <span className={styles.desc}>{o.desc}</span>
            </span>
          </div>
        ))}
      </div>
      <div className={styles.footer}>{current ? OPTIONS.find((o) => o.value === current)?.name ?? '—' : '默认权限'}</div>
    </div>,
    document.body,
  )
}
