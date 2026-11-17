/**
 * 设置 · 业务系统 · **显示设置**（左侧表单菜单 + 右侧设置工作区）。
 *
 * 做什么：挑一张表单，调它的**列表列顺序与列名**、**表单显示名**，调左菜单顺序，
 * 保存后直接写回正式契约（`x-i18n.display.list` / `x-i18n.fields` / `x-i18n.title` /
 * 文档级 `x-dasep-view-order`），版本号 / spec_hash 前移，旧版本进 `history/`。
 *
 * ★ 改名与排序**改完立刻保存**（用户 2026-11-17 实报「菜单名改了没保存，回来就变回去」）：
 *   表单名在 Enter / 失焦那一刻就写契约；左菜单在拖完松手那一刻就写契约。
 *   只有列顺序 / 列名还留「保存」按钮 —— 那是一组需要一起确认的改动。
 *
 * ★ 排序一律**拖动**：左菜单拖动调顺序、右侧列拖动调顺序，不用上下箭头按钮。
 *
 * 左侧数据源与全域数映左树**同一条链**（`reflectCatalog` → `buildReflectTree`），
 * 所以这里能调的表单就是页面上能打开的表单，且标题一致。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { ICONS, toast } from '@dasep-ai/component'
import { loadRealCatalog, reflectSystems } from '../overview/data/reflect.ts'
import { createRpcClient, type ViewColumnDto, type ViewLayoutResult } from '../overview/services/client.ts'
import styles from './view-layout-settings.module.scss'

const client = createRpcClient()

interface MenuItem {
  /** = 视图 id（`openapi:<systemId>_<path…>`） */
  viewId: string
  /** 表单标题（与左树一致） */
  title: string
  /** 分组标题：系统 / 系统 · 模块 */
  group: string
  /** 是否在全域数映里隐藏了（隐藏的仍列在这里，才有「恢复显示」的入口） */
  hidden: boolean
}

/** 把目录树摊平成「分组 + 表单」两级菜单（只收该系统下的表单）。 */
function menuOf(systemId: string): MenuItem[] {
  const out: MenuItem[] = []
  for (const system of reflectSystems()) {
    if (systemId !== '' && system.connectorId !== systemId) continue
    const systemName = system.instanceName !== '' ? system.instanceName : system.systemName
    const loose = system.views ?? []
    for (const view of loose) out.push({ viewId: view.viewId, title: view.title, group: systemName, hidden: false })
    for (const module of system.modules) {
      for (const view of module.views) {
        out.push({
          viewId: view.viewId,
          title: view.title,
          group: `${systemName} · ${module.name}`,
          hidden: false,
        })
      }
    }
  }
  return out
}

/** 视图 id 的「与系统无关尾部」：`openapi:<任意前缀>_api_…` → `api_…`（前端只用来配对分组）。 */
function tailOfView(id: string): string {
  const hit = /^openapi:\S+?_?(api_[\s\S]*)$/.exec(id)
  return hit === null ? id : hit[1]
}

/**
 * 菜单来源：**优先**走 `viewLayoutList`（它连隐藏项一起给，且顺序就是契约里存的顺序）。
 *
 * 为什么要单列：`reflectSystems()` 是左树的目录，隐藏项已被剔掉；只靠它的话，
 * 用户在设置里一隐藏，这项就从菜单里消失，再也点不回来。目录拿不到时再回落。
 *
 * ★ 两边的 id 前缀不一样（目录用连接器 / 实例名 `oas-…`，契约用系统 id `sys-…`），
 *   所以分组要按**尾部**配对，否则分组标题会显示成系统 id。
 */
async function loadMenu(systemId: string): Promise<MenuItem[]> {
  try {
    const res = await client.viewLayoutList(systemId)
    const titles = menuOf(systemId)
    return res.views.map((v) => {
      const tail = tailOfView(v.viewId)
      const known = titles.find((m) => m.viewId === v.viewId || tailOfView(m.viewId) === tail)
      return {
        viewId: v.viewId,
        title: v.title !== '' ? v.title : (known?.title ?? ''),
        group: known?.group ?? '',
        hidden: v.hidden,
      }
    })
  } catch {
    return menuOf(systemId)
  }
}

/** 拖动排序：把 `from` 挪到 `to`（返回新数组，不改原数组）。 */
function moveItem<T>(list: readonly T[], from: number, to: number): T[] {
  if (from === to || from < 0 || to < 0 || from >= list.length || to >= list.length) return [...list]
  const next = [...list]
  const [item] = next.splice(from, 1)
  next.splice(to, 0, item)
  return next
}

const EVIDENCE_TEXT: Record<string, string> = {
  'dom-table': '列顺序来自录制到的页面表头',
  'api-response': '列来自接口返回字段（那一页的表头没录到，列名可能是英文）',
  manual: '列是人工调过的',
  none: '列还没定，先按接口字段兜底',
}

/** 显示设置页（**系统级**：由系统接入那一行的「设置」进来，只列该系统的表单）。 */
export default function ViewLayoutSettings({
  systemId,
  systemName,
  onBack,
}: {
  /** 系统 id（`dasep_business_system.id`）；空 = 列全部系统 */
  systemId: string
  /** 系统名（只用于标题） */
  systemName?: string
  /** 回「系统接入」列表 */
  onBack?: () => void
}) {
  const [menu, setMenu] = useState<MenuItem[]>([])
  const [menuError, setMenuError] = useState('')
  const [keyword, setKeyword] = useState('')
  const [selected, setSelected] = useState('')
  const dragFrom = useRef<number | null>(null)
  const dragOver = useRef<number | null>(null)

  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        await loadRealCatalog()
        if (!alive) return
        const items = await loadMenu(systemId)
        if (!alive) return
        setMenu(items)
        if (items.length > 0) setSelected((prev) => (prev !== '' ? prev : items[0].viewId))
      } catch (e) {
        if (alive) setMenuError(String((e as Error)?.message ?? e))
      }
    })()
    return () => {
      alive = false
    }
  }, [systemId])

  const filtering = keyword.trim() !== ''
  const shown = useMemo(() => {
    const kw = keyword.trim().toLowerCase()
    if (kw === '') return menu
    return menu.filter((m) => m.title.toLowerCase().includes(kw) || m.group.toLowerCase().includes(kw))
  }, [menu, keyword])

  const selectedItem = menu.find((m) => m.viewId === selected)

  /** 拖完立刻把新顺序写回契约（不用再点保存）。 */
  const persistOrder = async (next: readonly MenuItem[]) => {
    const anchor = selected !== '' ? selected : (next[0]?.viewId ?? '')
    if (anchor === '' || next.length === 0) return
    try {
      await client.viewLayoutSave(anchor, [], { order: next.map((m) => m.viewId) })
      toast('左侧菜单顺序已保存', { kind: 'success' })
      void loadRealCatalog()
      setMenu(await loadMenu(systemId))
    } catch (e) {
      toast(String((e as Error)?.message ?? e), { kind: 'error' })
    }
  }

  /** 拖动只在「没过滤」时可用 —— 过滤后看到的不是全序，挪了会算错位置。 */
  const onDrop = (toIndex: number) => {
    const from = dragFrom.current
    dragFrom.current = null
    dragOver.current = null
    if (from === null || filtering) return
    const next = moveItem(menu, from, toIndex)
    setMenu(next)
    void persistOrder(next)
  }

  return (
    <div className={styles.wrap}>
      <div className={styles.menu}>
        <div className={styles.menuHead}>
          <span className={styles.menuTitle}>{systemName ?? '表单'}</span>
          <span className={styles.menuCount}>{menu.length}</span>
        </div>
        {onBack !== undefined && (
          <button type="button" className={styles.backLink} onClick={onBack}>
            ← 回系统接入
          </button>
        )}
        <div className={styles.searchBox}>
          <input
            className={styles.search}
            value={keyword}
            placeholder="按表单名过滤…"
            onChange={(event) => setKeyword(event.target.value)}
          />
          {keyword !== '' && (
            <button type="button" className={styles.searchClear} title="清空" onClick={() => setKeyword('')}>
              {ICONS['close']}
            </button>
          )}
        </div>
        <div className={styles.menuList}>
          {menuError !== '' && <div className={styles.menuEmpty}>{menuError}</div>}
          {menuError === '' && shown.length === 0 && (
            <div className={styles.menuEmpty}>
              {menu.length === 0 ? '还没有已提交的契约：先在「契约生成 / 系统接入」里导入一份。' : '没有匹配的表单'}
            </div>
          )}
          {shown.map((item, index) => {
            const groupOf = item.group !== '' ? item.group : (systemName ?? '')
            const prev = index === 0 ? undefined : shown[index - 1]
            const prevGroup = prev === undefined ? '' : prev.group !== '' ? prev.group : (systemName ?? '')
            const newGroup = prev === undefined || prevGroup !== groupOf
            return (
              <div
                key={item.viewId}
                className={`${styles.menuRow} ${dragOver.current === index ? styles.menuRowOver : ''}`}
                onDragOver={(event) => {
                  if (filtering) return
                  event.preventDefault()
                  dragOver.current = index
                }}
                onDrop={(event) => {
                  event.preventDefault()
                  onDrop(index)
                }}
              >
                {newGroup && groupOf !== '' && <div className={styles.group}>{groupOf}</div>}
                <div className={`${styles.itemWrap} ${item.viewId === selected ? styles.itemWrapOn : ''}`}>
                  {!filtering && (
                    <span
                      className={styles.grip}
                      title="按住拖动调整菜单顺序（松手即保存）"
                      draggable
                      onDragStart={(event) => {
                        dragFrom.current = index
                        event.dataTransfer.effectAllowed = 'move'
                      }}
                      onDragEnd={() => {
                        dragFrom.current = null
                        dragOver.current = null
                      }}
                    >
                      ⋮⋮
                    </span>
                  )}
                  <button
                    type="button"
                    className={`${item.viewId === selected ? styles.itemOn : styles.item} ${
                      item.hidden ? styles.itemHidden : ''
                    }`}
                    title={`${item.viewId}${item.hidden ? '（已隐藏）' : ''}`}
                    onClick={() => setSelected(item.viewId)}
                  >
                    {item.title}
                    {item.hidden && <span className={styles.hiddenTag}>已隐藏</span>}
                  </button>
                </div>
              </div>
            )
          })}
        </div>
        {menu.length > 0 && (
          <div className={styles.menuHint}>
            {filtering ? '过滤状态下不能拖动排序，清空搜索后再拖' : '按住 ⋮⋮ 拖动即可调整左侧菜单顺序，松手就保存'}
          </div>
        )}
      </div>

      <div className={styles.work}>
        {selectedItem === undefined ? (
          <div className={styles.placeholder}>左侧挑一张表单，右边就能调它的列表列顺序、列名和表单名。</div>
        ) : (
          <LayoutEditor
            key={selectedItem.viewId}
            viewId={selectedItem.viewId}
            title={selectedItem.title}
            hidden={selectedItem.hidden}
            onSavedTitle={(next) => {
              setMenu((prev) => prev.map((m) => (m.viewId === selectedItem.viewId ? { ...m, title: next } : m)))
            }}
            onSavedHidden={(next) => {
              setMenu((prev) => prev.map((m) => (m.viewId === selectedItem.viewId ? { ...m, hidden: next } : m)))
            }}
          />
        )}
      </div>
    </div>
  )
}

/** 右侧工作区：读那张表单的现有口径 → 增删列 / 拖动排序 / 列名 / 表单名 → 保存写回契约。 */
function LayoutEditor({
  viewId,
  title,
  hidden,
  onSavedTitle,
  onSavedHidden,
}: {
  viewId: string
  title: string
  /** 当前是否已隐藏（隐藏后左树 / 全域数映不显示，设置页仍可点回来） */
  hidden: boolean
  onSavedTitle: (title: string) => void
  onSavedHidden: (hidden: boolean) => void
}) {
  const [layout, setLayout] = useState<ViewLayoutResult | null>(null)
  const [columns, setColumns] = useState<ViewColumnDto[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  /** 隐藏态（由父级传入；切换后立刻保存） */
  const [isHidden, setIsHidden] = useState(hidden)
  /** 表单显示名（改完立刻保存，不等「保存」按钮） */
  const [name, setName] = useState(title)
  const [editingName, setEditingName] = useState(false)
  const dragFrom = useRef<number | null>(null)
  const dragOver = useRef<number | null>(null)

  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const res = await client.viewLayoutGet(viewId)
        if (!alive) return
        setLayout(res)
        setColumns(res.columns)
        setIsHidden(res.hidden)
        if (res.title !== '') setName(res.title)
      } catch (e) {
        if (alive) setError(String((e as Error)?.message ?? e))
      }
    })()
    return () => {
      alive = false
    }
  }, [viewId])

  const rest = useMemo(() => {
    const taken = new Set(columns.map((c) => c.field))
    return (layout?.available ?? []).filter((a) => !taken.has(a.field))
  }, [layout, columns])

  /** 表单名：Enter / 失焦即写回契约（用户明确要求不用再点保存）。 */
  const commitName = async () => {
    setEditingName(false)
    const clean = name.trim()
    if (clean === '' || clean === title) {
      setName(title)
      return
    }
    try {
      setBusy(true)
      const res = await client.viewLayoutSave(viewId, [], { title: clean })
      onSavedTitle(clean)
      if (res.version !== '') setLayout((prev) => (prev === null ? prev : { ...prev, version: res.version }))
      toast(`表单名已改为「${clean}」并写回契约`, { kind: 'success' })
      void loadRealCatalog()
    } catch (e) {
      const message = String((e as Error)?.message ?? e)
      setError(message)
      setName(title)
      toast(message, { kind: 'error' })
    } finally {
      setBusy(false)
    }
  }

  /** 隐藏 / 显示：切换后**立刻**写回契约（`x-dasep-view-hidden`），左树与全域数映同步。 */
  const toggleHidden = async () => {
    if (busy) return
    const next = !isHidden
    setBusy(true)
    setError('')
    try {
      const res = await client.viewLayoutSave(viewId, [], { hidden: next })
      setIsHidden(res.hidden)
      if (res.version !== '') setLayout((prev) => (prev === null ? prev : { ...prev, version: res.version }))
      onSavedHidden(res.hidden)
      toast(next ? '已隐藏：全域数映里不再显示这张表单' : '已恢复显示：全域数映里重新出现这张表单', {
        kind: 'success',
      })
      void loadRealCatalog()
    } catch (e) {
      const message = String((e as Error)?.message ?? e)
      setError(message)
      toast(message, { kind: 'error' })
    } finally {
      setBusy(false)
    }
  }

  const save = async () => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const res = await client.viewLayoutSave(viewId, columns)
      toast('显示设置已写回契约（旧版本已留档）', { kind: 'success' })
      if (res.version !== '') setLayout((prev) => (prev === null ? prev : { ...prev, version: res.version }))
      // 让下一页全域数映拿到新口径（目录是模块级缓存，这里主动刷一次）
      void loadRealCatalog()
    } catch (e) {
      const message = String((e as Error)?.message ?? e)
      setError(message)
      toast(message, { kind: 'error' })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={styles.editor}>
      <div className={styles.workHead}>
        <div className={styles.workTitle}>
          显示设置 ·
          {editingName ? (
            <input
              className={styles.titleInput}
              value={name}
              autoFocus
              maxLength={20}
              placeholder="表单显示名"
              onChange={(event) => setName(event.target.value)}
              onBlur={() => void commitName()}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void commitName()
                if (event.key === 'Escape') {
                  setName(title)
                  setEditingName(false)
                }
              }}
            />
          ) : (
            <span className={styles.titleText}>{name.trim() === '' ? title : name}</span>
          )}
          <button
            type="button"
            className={styles.titleEdit}
            title="改这个名字（确认后立刻写回契约，左树与全域数映同步生效）"
            onClick={() => setEditingName(true)}
          >
            {ICONS['pencil'] ?? '✎'}
          </button>
        </div>
        <div className={styles.headActions}>
          <button
            type="button"
            className={isHidden ? styles.hiddenBtnOn : styles.hiddenBtn}
            disabled={busy}
            title={isHidden ? '恢复显示：让这张表单重新出现在全域数映左树' : '隐藏：这张表单不再出现在全域数映左树（随时可恢复）'}
            onClick={() => void toggleHidden()}
          >
            {isHidden ? '显示' : '隐藏'}
          </button>
          <button type="button" className={styles.saveBtn} onClick={() => void save()} disabled={busy || layout === null}>
            {busy ? '保存中…' : '保存'}
          </button>
        </div>
      </div>
      <div className={styles.workSub}>
        {EVIDENCE_TEXT[layout?.evidence ?? 'none'] ?? '列来源未知'}。列表按下面的顺序取列；显示名留空就用原来的（不改名、不编造）。
      </div>
      <div className={styles.contract}>
        <span className={styles.contractPath}>{layout?.contractPath ?? ''}</span>
        {layout !== null && layout.version !== '' && <span className={styles.version}>当前版本 {layout.version}</span>}
      </div>

      {error !== '' && <div className={styles.error}>{error}</div>}

      <div className={styles.panes}>
        <div className={styles.pane}>
          <div className={styles.paneHead}>列表显示的列（{columns.length}）</div>
          <div className={styles.rows}>
            {columns.map((column, index) => (
              <div
                key={column.field}
                className={`${styles.row} ${dragOver.current === index ? styles.rowOver : ''}`}
                onDragOver={(event) => {
                  event.preventDefault()
                  dragOver.current = index
                }}
                onDrop={(event) => {
                  event.preventDefault()
                  const from = dragFrom.current
                  dragFrom.current = null
                  dragOver.current = null
                  if (from === null) return
                  setColumns((prev) => moveItem(prev, from, index))
                }}
              >
                <span
                  className={styles.grip}
                  title="按住拖动调整列顺序"
                  draggable
                  onDragStart={(event) => {
                    dragFrom.current = index
                    event.dataTransfer.effectAllowed = 'move'
                  }}
                  onDragEnd={() => {
                    dragFrom.current = null
                    dragOver.current = null
                  }}
                >
                  ⋮⋮
                </span>
                <span className={styles.order}>{index + 1}</span>
                <span className={styles.field} title={column.field}>
                  {column.field}
                </span>
                <input
                  className={styles.labelInput}
                  value={column.label}
                  placeholder="显示名（留空用原样）"
                  onChange={(event) => {
                    const label = event.target.value
                    setColumns((prev) => prev.map((c, i) => (i === index ? { ...c, label } : c)))
                  }}
                />
                <button
                  type="button"
                  className={styles.iconBtnDanger}
                  title="从列表里去掉"
                  disabled={columns.length <= 1}
                  onClick={() => setColumns((prev) => prev.filter((_, i) => i !== index))}
                >
                  ✕
                </button>
              </div>
            ))}
            {columns.length === 0 && <div className={styles.hint}>还没读到列（保存按钮此时不可用）。</div>}
          </div>
        </div>

        <div className={styles.pane}>
          <div className={styles.paneHead}>接口里还有的字段（{rest.length}）</div>
          <div className={styles.rows}>
            {rest.length === 0 && <div className={styles.hint}>接口返回的字段都已经在列表里了。</div>}
            {rest.map((item) => (
              <div className={styles.rowAdd} key={item.field}>
                <span className={styles.field} title={item.field}>
                  {item.field}
                </span>
                <span className={styles.availableLabel}>{item.label}</span>
                <button
                  type="button"
                  className={styles.addBtn}
                  onClick={() => setColumns((prev) => (prev.some((c) => c.field === item.field) ? prev : [...prev, item]))}
                >
                  加为列
                </button>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}
