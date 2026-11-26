/**
 * MultiSelectDropdown —— 通用多选下拉框（dasep-component 共享层）。
 *
 * 供向导/表单把多选（Skill、能力白名单、标签…）压成一行控件：
 * 触发器展示已选 chips（或占位文案），点击展开 fixed 定位面板（复用 useAnchoredPopup，
 * 抗外层滚动容器裁切），逐行勾选；面板顶部常驻搜索框，按「名称 + 说明」实时过滤
 * （输入即过滤，不带按钮）。
 * 仅展示+收集，不绑定数据源；全部使用壳主题令牌，随亮暗主题自适应。
 */
import { useEffect, useRef, useState } from 'react'
import { useAnchoredPopup } from '../automation/useAnchoredPopup'
import { getDefaultLogger, sanitizeValue } from '@dasep-ai/common'
import styles from './multi-select.module.scss'

const log = getDefaultLogger('dasep-ui.multi-select')

export interface MultiSelectOption {
  value: string
  /** 展示名；缺省 = value 本身。下拉面板行里显示这个名字。 */
  label?: string
  /**
   * 已选 chip 上显示的名字；不传则回落 `label`。
   * 用于「下拉项带角色/描述、但选中后只显示本名」的场景（如团队成员：下拉显示「名字 · 角色」，
   * 选中后只显示名字）。
   */
  chipLabel?: string
  /** 行尾弱提示（如归属、说明、权限标记） */
  hint?: string
  /** 第二行说明（如中文描述）；与聊天 / 弹出层一致的「名称 + 说明」两行布局 */
  description?: string
}

export interface MultiSelectDropdownProps {
  options: (string | MultiSelectOption)[]
  value: string[]
  onChange: (next: string[]) => void
  placeholder?: string
  /** 面板顶部搜索框占位文案；按 value / label / description 实时过滤（不区分大小写） */
  searchPlaceholder?: string
  disabled?: boolean
  /**
   * 初始即展开。**默认不要用**：弹窗/表单刚打开时自动弹下拉会遮挡后续输入框
   * （2026-11-25「添加自定义模型」踩过）。只有整页就是「从这个清单里选」这种单一目的时才考虑。
   * 仍是同一个下拉，点外部区域照常收起。
   */
  defaultOpen?: boolean
}

/** 取某 value 对应的选项（含已选但不在选项表中的历史值）。 */
function findRow(rows: MultiSelectOption[], v: string): MultiSelectOption | undefined {
  return rows.find((r) => r.value === v)
}

export default function MultiSelectDropdown({
  options,
  value,
  onChange,
  placeholder = '请选择…',
  searchPlaceholder = '搜索名称或说明…',
  disabled = false,
  defaultOpen = false,
}: MultiSelectDropdownProps) {
  const [open, setOpen] = useState(defaultOpen)
  const [query, setQuery] = useState('')
  const anchorRef = useRef<HTMLButtonElement>(null)
  const prevOpen = useRef(false)
  const { popupRef, popupStyle } = useAnchoredPopup(open, anchorRef, () => setOpen(false), {
    dir: 'down',
    align: 'left',
    matchAnchorWidth: true,
  })

  // 收起时清空搜索词，下次展开回到全量列表；并记一条「批量选择确认」（收起 = 用户结束本次多选）。
  useEffect(() => {
    if (prevOpen.current && !open) {
      log.info('多选下拉已收起（批量选择确认）', {
        op: 'select',
        where: 'components/multi-select/MultiSelectDropdown.tsx#close',
        fields: { selectedCount: value.length, selected: sanitizeValue(value) },
      })
    }
    prevOpen.current = open
    if (!open) setQuery('')
  }, [open, value])

  // 规范化选项；已选但不在选项表中的值（如历史自定义能力）也照常展示可取消。
  const rows: MultiSelectOption[] = options.map((o) =>
    typeof o === 'string' ? { value: o } : o,
  )
  for (const v of value) {
    if (!rows.some((o) => o.value === v)) rows.push({ value: v })
  }

  // 搜索过滤：名称（value/label）+ 第二行说明一起匹配，输入即过滤、无需按钮。
  const q = query.trim().toLowerCase()
  const visible =
    q === ''
      ? rows
      : rows.filter((o) =>
          `${o.value} ${o.label ?? ''} ${o.description ?? ''}`.toLowerCase().includes(q),
        )

  const toggle = (v: string) => {
    onChange(value.includes(v) ? value.filter((x) => x !== v) : [...value, v])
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
          value.map((v) => {
            const row = findRow(rows, v)
            const shown = row?.chipLabel ?? row?.label ?? v
            return (
              <span key={v} className={styles.chip}>
                {/* 已选项显示 chipLabel（回落 label），只显示本名而不带角色/描述。 */}
                {shown}
                <button
                  type="button"
                  className={styles.chipRemove}
                  aria-label={`移除 ${shown}`}
                  onClick={(e) => {
                    e.stopPropagation()
                    toggle(v)
                  }}
                >
                  ✕
                </button>
              </span>
            )
          })
        )}
        <span className={styles.caret} aria-hidden="true">▾</span>
      </button>
      {open && (
        <div ref={popupRef} className={styles.panel} style={popupStyle}>
          <div className={styles.search}>
            <input
              className={styles.searchInput}
              value={query}
              placeholder={searchPlaceholder}
              aria-label="搜索选项"
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          {visible.length === 0 ? (
            <div className={styles.empty}>{rows.length === 0 ? '暂无选项' : '无匹配项'}</div>
          ) : (
            visible.map((o) => {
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
                  <span className={styles.rowMain}>
                    <span className={styles.rowLabel}>{o.label ?? o.value}</span>
                    {o.description !== undefined && (
                      <span className={styles.rowDesc}>{o.description}</span>
                    )}
                  </span>
                  {o.hint !== undefined && <span className={styles.rowHint}>{o.hint}</span>}
                </div>
              )
            })
          )}
        </div>
      )}
    </>
  )
}
