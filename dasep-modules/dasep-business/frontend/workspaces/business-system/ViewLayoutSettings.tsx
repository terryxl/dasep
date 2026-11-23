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
import { createRpcClient, type ReflectActionDto, type ViewColumnDto, type ViewLayoutResult } from '../overview/services/client.ts'
import ContractSourceEditor from './ContractSourceEditor.tsx'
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

/** 当前生效动作的中文（后端算好返回，前端只翻译，不自己推）。 */
const EFFECTIVE_TEXT: Record<string, string> = {
  approve: '需审核',
  pass: '放行',
  block: '拒绝',
  redact: '放行·脱敏',
  limit: '受限',
  unknown: '未知',
}

/** 显示设置页（**系统级**：由系统接入那一行的「设置」进来，只列该系统的表单）。 */
export default function ViewLayoutSettings({
  systemId,
  systemName,
  onBack,
  embedded = false,
  section,
}: {
  /** 系统 id（`dasep_business_system.id`）；空 = 列全部系统 */
  systemId: string
  /** 系统名（只用于标题） */
  systemName?: string
  /** 回「系统接入」列表 */
  onBack?: () => void
  /**
   * 嵌入到「系统详情页」时置 true：**不画自己的页签条和返回链接**，
   * 由外层详情页的 5 个页签统一切换（2026-11-20 用户要求把这里的两个页签并进详情页）。
   */
  embedded?: boolean
  /** 嵌入时由外层指定看哪一段（`layout` = UI 设置，`source` = 契约源码）。 */
  section?: 'layout' | 'source'
}) {
  const [menu, setMenu] = useState<MenuItem[]>([])
  const [menuError, setMenuError] = useState('')
  const [keyword, setKeyword] = useState('')
  const [selected, setSelected] = useState('')
  /** 独立打开时的页签：UI 设置（列/名字/顺序）｜契约源码（整份文本，可增删接口） */
  const [tab, setTab] = useState<'layout' | 'source'>('layout')
  /** 嵌入模式下由外层决定当前段；独立打开沿用内部页签。 */
  const active: 'layout' | 'source' = embedded && section !== undefined ? section : tab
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
  const persistOrder = async (next: readonly MenuItem[]) => {    const anchor = selected !== '' ? selected : (next[0]?.viewId ?? '')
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

  /** 左侧每一项的「显示 / 隐藏」开关：点一下就写回契约，全域数映随之增删这张表单。 */
  const toggleViewHidden = async (item: MenuItem) => {
    try {
      const next = !item.hidden
      const res = await client.viewLayoutSave(item.viewId, [], { hidden: next })
      toast(next ? `已隐藏「${item.title}」：全域数映里不再显示` : `已恢复显示「${item.title}」`, { kind: 'success' })
      setMenu((prev) => prev.map((m) => (m.viewId === item.viewId ? { ...m, hidden: res.hidden } : m)))
      void loadRealCatalog()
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
    <div className={embedded ? styles.pageEmbedded : styles.page}>
      {!embedded && (
        <div className={styles.tabs}>
          <button
            type="button"
            className={active === 'layout' ? styles.tabOn : styles.tab}
            onClick={() => setTab('layout')}
          >
            UI设置
          </button>
          <button
            type="button"
            className={active === 'source' ? styles.tabOn : styles.tab}
            onClick={() => setTab('source')}
          >
            契约源码
          </button>
          {onBack !== undefined && (
            <button type="button" className={styles.backLink} onClick={onBack}>
              ← 回系统接入
            </button>
          )}
        </div>
      )}
      {active === 'source' ? (
        <div className={styles.wrapSource}>
          <ContractSourceEditor systemId={systemId} systemName={systemName} />
        </div>
      ) : (
        <div className={styles.wrap}>
          <div className={styles.menu}>
            <div className={styles.menuHead}>
              <span className={styles.menuTitle}>{systemName ?? '表单'}</span>
              <span className={styles.menuCount}>{menu.length}</span>
            </div>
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
                  {/* 显示/隐藏开关：显示中的点 ✕ 收起来，已隐藏的点 ✓ 放回来（点一下立刻写回契约） */}
                  <button
                    type="button"
                    className={item.hidden ? styles.visToggleOn : styles.visToggleOff}
                    title={item.hidden ? '显示：让这张表单重新出现在全域数映' : '隐藏：这张表单不再出现在全域数映（随时可恢复）'}
                    onClick={() => void toggleViewHidden(item)}
                  >
                    {item.hidden ? '✓' : '✕'}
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
            systemId={systemId}
            onSavedTitle={(next) => {
              setMenu((prev) => prev.map((m) => (m.viewId === selectedItem.viewId ? { ...m, title: next } : m)))
            }}
          />
        )}
      </div>
        </div>
      )}
    </div>
  )
}

/** 右侧工作区：读那张表单的现有口径 → 增删列 / 拖动排序 / 列名 / 表单名 → 保存写回契约。 */
function LayoutEditor({
  viewId,
  title,
  systemId,
  onSavedTitle,
}: {
  viewId: string
  title: string
  /** 系统 id（`dasep_business_system.id`）：自定义审批档位按**系统**存成一个文件。 */
  systemId: string
  onSavedTitle: (title: string) => void
}) {
  const [layout, setLayout] = useState<ViewLayoutResult | null>(null)
  const [columns, setColumns] = useState<ViewColumnDto[]>([])
  /** 这张表单的页面功能按钮（新增 / 修改 / 删除）——契约里没有就不出现在这里 */
  const [actions, setActions] = useState<ReflectActionDto[]>([])
  /** 读按钮清单失败时的原文（读失败 ≠ 契约里没有，必须分开显示，别让用户误判） */
  const [actionsError, setActionsError] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  /** 审批档位保存中（与的"保存"互不影响，但共用一把锁更稳：都写磁盘 + 刷目录） */
  const [overrideBusy, setOverrideBusy] = useState(false)
  /** 部署形态：`saas` 下档位以云端下发为准，四档只展示不可改 */
  const [saas, setSaas] = useState(false)
  /** 该系统的档位文件路径（本地形态展示给用户，方便直接去目录手改） */
  const [overrideFile, setOverrideFile] = useState('')
  /** 表单显示名（改完立刻保存，不等「保存」按钮） */
  const [name, setName] = useState(title)
  const [editingName, setEditingName] = useState(false)
  const dragFrom = useRef<number | null>(null)
  const dragOver = useRef<number | null>(null)

  /**
   * 目录（左树 / 全域数映）用的视图 id。
   *
   * 菜单这里的 `viewId` 来自 `viewLayoutList`，前缀是**系统 id**（`openapi:sys-…`），
   * 而目录里的表单是 `openapi:oas-<实例>_…`——同一个表单两种写法。
   * 后端 `reflectActions` 认的是目录那份，所以按「尾部 `api_…`」换成目录 id 再查按钮清单。
   */
  const reflectViewId = useMemo(() => {
    const tail = tailOfView(viewId)
    for (const system of reflectSystems()) {
      const all = [...(system.views ?? []), ...system.modules.flatMap((m) => m.views)]
      for (const view of all) if (tailOfView(view.viewId) === tail) return view.viewId
    }
    return viewId
  }, [viewId])

  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        // 形态 + 档位文件路径：本地才展示"可手改"，SaaS 下四档只读
        try {
          const mode = await client.deploymentMode()
          if (!alive) return
          setSaas(mode === 'saas')
          if (mode !== 'saas' && systemId !== '') {
            const ov = await client.approvalOverridesGet(systemId)
            if (!alive) return
            setOverrideFile(ov.filePath)
          }
        } catch {
          /* 取不到形态就按本地处理（不挡用户操作） */
        }
        const res = await client.viewLayoutGet(viewId)
        if (!alive) return
        setLayout(res)
        setColumns(res.columns)
        if (res.title !== '') setName(res.title)
        // 页面功能按钮：契约里真有 create/update/delete 才出（读不到就空，不编）
        try {
          const acts = await client.reflectActions(reflectViewId)
          if (!alive) return
          setActions(acts.ops)
          setActionsError(acts.ops.length === 0 && acts.error !== undefined && acts.error !== '' ? acts.error : '')
        } catch (e) {
          if (!alive) return
          setActions([])
          setActionsError(String((e as Error)?.message ?? e))
        }
      } catch (e) {
        if (alive) setError(String((e as Error)?.message ?? e))
      }
    })()
    return () => {
      alive = false
    }
  }, [viewId, reflectViewId])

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

  /** 页面功能按钮的显示 / 隐藏：点一下立刻写回契约（`x-dasep-action-hidden`）。 */
  const toggleAction = async (op: ReflectActionDto) => {
    if (busy) return
    const nextHidden = actions.filter((a) => a.hidden).map((a) => a.kind)
    const want = op.hidden ? nextHidden.filter((k) => k !== op.kind) : [...nextHidden, op.kind]
    setBusy(true)
    setError('')
    try {
      const res = await client.viewLayoutSave(viewId, [], { hiddenActions: want })
      setActions((prev) => prev.map((a) => (a.kind === op.kind ? { ...a, hidden: !op.hidden } : a)))
      if (res.version !== '') setLayout((prev) => (prev === null ? prev : { ...prev, version: res.version }))
      const cn = op.kind === 'create' ? '新增' : op.kind === 'update' ? '修改' : '删除'
      toast(op.hidden ? `已显示「${cn}」按钮` : `已隐藏「${cn}」按钮：列表上不再出现`, { kind: 'success' })
      void loadRealCatalog()
    } catch (e) {
      const message = String((e as Error)?.message ?? e)
      setError(message)
      toast(message, { kind: 'error' })
    } finally {
      setBusy(false)
    }
  }

  /**
   * 审批档位：**独立于契约**的一条自定义配置（一个系统一个 JSON，`~/.dasep/business/approval-overrides/`）。
   *
   * 主键是按钮的能力 id（`op.toolId`），所以改接口路径不会让档位失效。
   * 四档里「跟随默认」= 删掉这个键（回落到 `config/business-approval.json` 的默认口径）。
   *
   * ★ 写完**立刻**让后端刷新业务目录：策略版本变了，注册进审批中枢的声明必须跟着换，
   *   不然就是"UI 上写着不审核、实际还在建单"。刷新后再**重读**按钮清单 ——
   *   `effective` 由后端算，前端不自己推。
   */
  const setOverride = async (op: ReflectActionDto, effect: 'approve' | 'pass' | 'block' | null) => {
    if (busy || overrideBusy || saas) return
    if (op.toolId === '') {
      toast('这个按钮还没生成工具（先在系统接入里部署一次），暂时无法单独设审批档位', { kind: 'error' })
      return
    }
    const sid = systemId !== '' ? systemId : (op.toolId.split('.')[0] ?? '')
    if (sid === '') {
      toast('拿不到系统 id，无法保存档位', { kind: 'error' })
      return
    }
    setOverrideBusy(true)
    setError('')
    try {
      const res = await client.approvalOverridesSet(sid, op.toolId, effect)
      if (res.error !== undefined && res.error !== '') {
        setError(res.error)
        toast(res.error, { kind: 'error' })
        return
      }
      const acts = await client.reflectActions(reflectViewId)
      setActions(acts.ops)
      const cn = op.kind === 'create' ? '新增' : op.kind === 'update' ? '修改' : '删除'
      const label = effect === null ? '跟随默认' : effect === 'approve' ? '必须审核' : effect === 'pass' ? '不审核' : '直接拒绝'
      toast(`「${cn}」已设为「${label}」，下一次调用即生效`, { kind: 'success' })
      void loadRealCatalog()
    } catch (e) {
      const message = String((e as Error)?.message ?? e)
      setError(message)
      toast(message, { kind: 'error' })
    } finally {
      setOverrideBusy(false)
    }
  }

  const save = async () => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const res = await client.viewLayoutSave(viewId, columns)
      toast('UI设置已写回契约（旧版本已留档）', { kind: 'success' })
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
          UI设置 ·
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
            title="改这个名字（确认后立刻写回契约，左树与业务系统同步生效）"
            onClick={() => setEditingName(true)}
          >
            {ICONS['pencil'] ?? '✎'}
          </button>
        </div>
        <div className={styles.headActions}>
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

      {/* 一整条列表：先列已经显示的列，没用到的字段直接跟在后面，不分块、不隔断 */}
      <div className={styles.flow}>
        {/* ★ 2026-11-20 用户要求：页面功能按钮放到上面，列表显示的列放到下面 */}
        <div className={styles.flowHead}>页面功能按钮（{actions.length}）</div>
        {actions.length > 0 && (
          <div className={styles.hint}>
            {saas
              ? '审批档位在云端形态下以云端下发为准，这里只展示「当前生效」；要调整请在云端管理端配置。'
              : '审批档位默认跟随「config/business-approval.json」；在这里单设只影响这个系统的这个按钮，保存后立即生效。查询、查看一律放行，不受审核拦截。'}
            {!saas && overrideFile !== '' && (
              <>
                {' '}档位文件：<span className={styles.contractPath}>{overrideFile}</span>（删掉某个键 = 回到跟随默认，手改后下一次判定即生效）
              </>
            )}
          </div>
        )}
        <div className={styles.rows}>
          {actions.length === 0 && (
            <div className={styles.hint}>
              {actionsError !== ''
                ? `读按钮清单失败：${actionsError}`
                : '这份契约里没有新增 / 修改 / 删除接口（要补的话：重录一遍并手动点一次对应按钮）。'}
            </div>
          )}
          {actions.map((op) => (
            <div className={`${styles.row} ${styles.rowRest}`} key={op.kind}>
              <span className={styles.gripOff} />
              <span className={styles.opKind}>{op.kind === 'create' ? '新增' : op.kind === 'update' ? '修改' : '删除'}</span>
              <span className={styles.fieldGrow} title={`${op.method} ${op.path}`}>
                {op.method} {op.path}
              </span>
              {/* 四档：跟随默认 / 强制审核 / 不审核 / 直接拒绝（存自定义档位文件，不进契约） */}
              <span className={styles.approvalPicker} title="这个按钮要不要走审批（当前生效：见右侧标签）">
                {([
                  ['default', null, '跟随默认'],
                  ['approve', 'approve', '强制审核'],
                  ['pass', 'pass', '不审核'],
                  ['block', 'block', '直接拒绝'],
                ] as const).map(([key, effect, label]) => {
                  const on = (op.override ?? 'default') === key
                  return (
                    <button
                      key={key}
                      type="button"
                      className={on ? `${styles.approvalChip} ${styles.approvalChipOn}` : styles.approvalChip}
                      disabled={busy || overrideBusy || saas || op.toolId === ''}
                      title={
                        saas
                          ? '云端形态：档位由云端下发，本地不生效'
                          : op.toolId === ''
                            ? '这个按钮还没生成工具，无法单设档位'
                            : label
                      }
                      onClick={() => void setOverride(op, effect)}
                    >
                      {label}
                    </button>
                  )
                })}
              </span>
              <span
                className={styles.approvalNow}
                title="当前实际生效的判定（后端算出来的，不是前端猜的）"
              >
                {EFFECTIVE_TEXT[op.effective] ?? op.effective}
              </span>
              <button
                type="button"
                className={op.hidden ? styles.iconBtn : styles.iconBtnDanger}
                disabled={busy}
                title={op.hidden ? '显示：让这个按钮重新出现在列表上' : '隐藏：列表上不再出现这个按钮（随时可恢复）'}
                onClick={() => void toggleAction(op)}
              >
                {op.hidden ? '✓' : '✕'}
              </button>
            </div>
          ))}
        </div>

        <div className={styles.flowHead}>
          <span>列表显示的列（{columns.length}）</span>
          <span className={styles.flowHeadSub}>接口里还有的字段（{rest.length}）</span>
        </div>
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
                {/* 一列：同一格子里改「显示名」，字段名退成格子右侧的小灰字（不再单独占一列） */}
                <span className={styles.fieldBox}>
                  <input
                    className={styles.labelInput}
                    value={column.label}
                    placeholder="显示名（留空用原样）"
                    onChange={(event) => {
                      const label = event.target.value
                      setColumns((prev) => prev.map((c, i) => (i === index ? { ...c, label } : c)))
                    }}
                  />
                  <span className={styles.fieldTag} title={column.field}>
                    {column.field}
                  </span>
                </span>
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
            {rest.map((item) => (
              <div className={`${styles.row} ${styles.rowRest}`} key={item.field}>
                <span className={styles.gripOff} />
                <span className={styles.order}>—</span>
                {/* 一列：字段名与中文名在同一个格子内，右侧是「加为列」 */}
                <span className={styles.fieldBox}>
                  <span className={styles.fieldText} title={`${item.field} ${item.label}`}>
                    {item.field}
                    {item.label !== '' && item.label !== item.field ? `（${item.label}）` : ''}
                  </span>
                  <button
                    type="button"
                    className={styles.addBtn}
                    onClick={() => setColumns((prev) => (prev.some((c) => c.field === item.field) ? prev : [...prev, item]))}
                  >
                    加为列
                  </button>
                </span>
              </div>
            ))}
            {rest.length === 0 && <div className={styles.hint}>接口返回的字段都已经在列表里了。</div>}
          </div>
      </div>
    </div>
  )
}

