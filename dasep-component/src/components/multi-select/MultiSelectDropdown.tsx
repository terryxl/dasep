/**
 * MultiSelectDropdown —— 通用多选下拉框（dasep-component 共享层）。
 *
 * 供向导/表单把多选（Skill、能力白名单、标签…）压成一行控件：
 * 触发器展示已选 chips（或占位文案），点击展开 fixed 定位面板（复用 useAnchoredPopup，
 * 抗外层滚动容器裁切），逐行勾选；`allowCustom` 时面板底部可输入并回车加入自定义值。
 * 仅展示+收集，不绑定数据源；全部使用壳主题令牌，随亮暗主题自适应。
 */
import { useRef, useState } from 'react'
import { useAnchoredPopup } from '../automation/useAnchoredPopup'
import styles from './multi-select.module.scss'

export interface MultiSelectOption {
  value: string
  /** 展示名；缺省 = value 本身 */
  label?: string
  /** 行尾弱提示（如归属、说明） */
  hint?: string
}

export interface MultiSelectDropdownProps {
  options: (string | MultiSelectOption)[]
  value: string[]
  onChange: (next: string[]) => void
  placeholder?: string
  /** 允许在面板底部输入自定义值（回车/点「添加」加入选中） */
  allowCustom?: boolean
  disabled?: boolean
}

export default function MultiSelectDropdown({
  options,
  value,
  onChange,
  placeholder = '请选择…',
  allowCustom = false,
  disabled = false,
}: MultiSelectDropdownProps) {
  const [open, setOpen] = useState(false)
  const [custom, setCustom] = useState('')
  const anchorRef = useRef<HTMLButtonElement>(null)
  const { popupRef, popupStyle } = useAnchoredPopup(open, anchorRef, () => setOpen(false), {
    dir: 'down',
    align: 'left',
  })

  // 规范化选项；已选但不在选项表中的值（如历史自定义能力）也照常展示可取消。
  const rows: MultiSelectOption[] = options.map((o) =>
    typeof o === 'string' ? { value: o } : o,
  )
  for (const v of value) {
    if (!rows.some((o) => o.value === v)) rows.push({ value: v })
  }

  const toggle = (v: string) => {
    onChange(value.includes(v) ? value.filter((x) => x !== v) : [...value, v])
  }

  const addCustom = () => {
    const v = custom.trim()
    if (v === '') return
    if (!value.includes(v)) onChange([...value, v])
    setCustom('')
  }

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className={styles.trigger}
        data-open={open}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
      >
        {value.length === 0 ? (
          <span className={styles.placeholder}>{placeholder}</span>
        ) : (
          value.map((v) => (
            <span key={v} className={styles.chip}>
              {v}
              <button
                type="button"
                className={styles.chipRemove}
                aria-label={`移除 ${v}`}
                onClick={(e) => {
                  e.stopPropagation()
                  toggle(v)
                }}
              >
                ✕
              </button>
            </span>
          ))
        )}
        <span className={styles.caret} aria-hidden="true">▾</span>
      </button>
      {open && (
        <div ref={popupRef} className={styles.panel} style={popupStyle}>
          {rows.length === 0 && !allowCustom && (
            <div className={styles.empty}>暂无选项</div>
          )}
          {rows.map((o) => {
            const on = value.includes(o.value)
            return (
              <div
                key={o.value}
                className={on ? `${styles.row} ${styles.rowOn}` : styles.row}
                role="button"
                tabIndex={0}
                onClick={() => toggle(o.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') toggle(o.value)
                }}
              >
                <span className={styles.box} aria-hidden="true">{on ? '✓' : ''}</span>
                <span className={styles.rowLabel}>{o.label ?? o.value}</span>
                {o.hint !== undefined && <span className={styles.rowHint}>{o.hint}</span>}
              </div>
            )
          })}
          {allowCustom && (
            <div className={styles.custom}>
              <input
                className={styles.customInput}
                value={custom}
                placeholder="输入自定义值，回车添加…"
                onChange={(e) => setCustom(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    addCustom()
                  }
                }}
              />
              <button type="button" className={styles.customAdd} disabled={custom.trim() === ''} onClick={addCustom}>
                添加
              </button>
            </div>
          )}
        </div>
      )}
    </>
  )
}
