/**
 * 常驻职责（Routine）**列表页**（2026-11-01 改版：弹窗 → 独立页）。
 *
 * 入口：员工行「…」→「常驻职责」（带该员工预筛）；页面内「＋ 创建职责」→ 独立新建页。
 *
 * 为什么从弹窗改成独立页 + 先到列表：
 *   1. 一个员工可以有多条职责（`dasep_employee_routine` 一行一条），弹窗里「列表 + 表单」挤在一起，
 *      条数一多就得在小框里滚两段；
 *   2. 新建/编辑是**一件事干到底**的表单（名字、指令、触发规则），跟「看有哪些职责」不是同一动作，
 *      混在一个弹窗里用户不知道先按哪个按钮（旧版「新建职责」在底部，很难找）。
 *
 * 版式对齐任务板（用户口径：所有风格参考任务板）：
 *   头部行（左上主按钮「＋ 创建职责」+ 标题 + 计数）
 *   搜索行（关键字 + 归属员工，两个控件等宽）
 *   列表（CSS Grid 固定列模板，表头与数据行共用同一套类 → 严格对齐）
 *   分页（复用模块内 TaskPager，默认 10 条/页）
 *
 * 数据自取：`routineList()` 不传 employeeId = **全量**（后端 list 无过滤条件），
 * 一次拉回前端过滤 —— 与任务板同一套路，避免「按员工扇出 N 次调用」。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ConfirmDialog, ICONS, toast } from '@dasep-ai/component'
import type { EmployeeDetail } from '@domain/index'
import type { RoutineWire } from './services/employee.rpc'
import { employeeDisplayName, type EmployeeRpc } from './shared'
import { describeFrequency, formatNext } from './routine-shared'
import TaskPager from './TaskPager'
import styles from './employees.module.scss'

export default function RoutineListPage({ rpc, employees, initialEmployeeId, onOpenCreate, onOpenEdit }: {
  rpc: EmployeeRpc
  /** 侧栏已加载的员工清单（列表只用来把 employeeId 翻成名字，不再多打一次 RPC）。 */
  employees: EmployeeDetail[]
  /** 从某个员工「…」跳进来时的预筛员工（'' / undefined = 全部）。 */
  initialEmployeeId?: string
  /** 「＋ 创建职责」→ 独立新建页（带上当前筛的员工，省掉一次选择）。 */
  onOpenCreate: (employeeId: string | null) => void
  /** 行内「编辑」→ 独立编辑页（预填该条职责）。 */
  onOpenEdit: (routine: RoutineWire) => void
}) {
  const [rows, setRows] = useState<RoutineWire[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [keyword, setKeyword] = useState('')
  const [empFilter, setEmpFilter] = useState(initialEmployeeId ?? '')
  const [busyId, setBusyId] = useState<string | null>(null)
  const [confirmDel, setConfirmDel] = useState<RoutineWire | null>(null)

  // 页面已挂着时从另一个员工「…」再跳进来 → 换筛选目标
  useEffect(() => {
    if (initialEmployeeId !== undefined) setEmpFilter(initialEmployeeId)
  }, [initialEmployeeId])

  const load = useCallback(async () => {
    try {
      setRows(await rpc.routineList())
      setLoadError(null)
    } catch (err) {
      setRows([])
      setLoadError(err instanceof Error ? err.message : String(err))
    }
  }, [rpc])

  useEffect(() => {
    void load()
  }, [load])

  /** 启停：先本地乐观更新（开关要跟手），失败再回滚并 toast。 */
  const toggle = async (r: RoutineWire) => {
    if (busyId !== null) return
    setBusyId(r.id)
    setRows((prev) => prev?.map((x) => (x.id === r.id ? { ...x, enabled: !x.enabled } : x)) ?? prev)
    try {
      const updated = await rpc.routineToggle(r.id, !r.enabled)
      setRows((prev) => prev?.map((x) => (x.id === updated.id ? updated : x)) ?? prev)
      // 成功也给一条可见回执（与员工启停同口径）：开关是乐观更新，
      // 没有 toast 时分不清「已落库」还是「只是本地先亮了一下」。
      toast(`「${r.name}」已${r.enabled ? '暂停' : '启用'}`, { kind: 'success' })
    } catch (err) {
      toast(`「${r.name}」${r.enabled ? '暂停' : '启用'}失败：${err instanceof Error ? err.message : String(err)}`, { kind: 'error' })
      await load()
    } finally {
      setBusyId(null)
    }
  }

  const remove = async (r: RoutineWire) => {
    setConfirmDel(null)
    try {
      await rpc.routineRemove(r.id)
      toast(`已删除职责「${r.name}」`, { kind: 'info' })
      await load()
    } catch (err) {
      toast(`删除「${r.name}」失败：${err instanceof Error ? err.message : String(err)}`, { kind: 'error' })
    }
  }

  const empName = (id: string): string => employees.find((e) => e.id === id)?.name ?? id

  const filtered = useMemo(() => {
    let list = rows ?? []
    const kw = keyword.trim().toLowerCase()
    if (kw !== '') {
      list = list.filter((r) => r.name.toLowerCase().includes(kw) || r.prompt.toLowerCase().includes(kw))
    }
    if (empFilter !== '') list = list.filter((r) => r.employeeId === empFilter)
    return list
  }, [rows, keyword, empFilter])

  const enabledCount = useMemo(() => (rows ?? []).filter((r) => r.enabled).length, [rows])

  // ── 分页（默认 10 条/页；筛选变化回第一页） ──
  const [page, setPage] = useState(1)
  const [size, setSize] = useState(10)
  useEffect(() => {
    setPage(1)
  }, [filtered])
  const pageCount = Math.max(1, Math.ceil(filtered.length / size))
  const safePage = Math.min(page, pageCount)
  const pageRows = filtered.slice((safePage - 1) * size, safePage * size)

  return (
    <aside className={[styles.chatPanel, styles.pagePanel].join(' ')}>
      {/* 头部行：左上主按钮「＋ 创建职责」（用户口径：不用翻到底部找）+ 标题 + 计数 */}
      <div className={`${styles.chatHead} ${styles.boardHead}`}>
        <button
          type="button"
          className={styles.pubHeadBtn}
          title="新建一条常驻职责（定时或事件触发，到点自动开工）"
          onClick={() => onOpenCreate(empFilter === '' ? null : empFilter)}
        >
          ＋ 创建职责
        </button>
        <span className={styles.chatAvatar} aria-hidden="true">{ICONS['refresh']}</span>
        <span className={styles.boardTitle}>常驻职责</span>
        <span className={styles.rlistMeta}>
          共 {rows === null ? '…' : rows.length} 条 · 启用 {rows === null ? '…' : enabledCount} 条
        </span>
      </div>

      {/* 搜索行（纯控件）：关键字 + 归属员工（等宽） */}
      <div className={styles.boardToolbar}>
        <input
          className={styles.boardSearchInput}
          value={keyword}
          placeholder="搜索职责名或指令内容…"
          onChange={(e) => setKeyword(e.target.value)}
        />
        <select
          className={styles.boardTargetSelect}
          value={empFilter}
          onChange={(e) => setEmpFilter(e.target.value)}
          aria-label="按归属员工筛选"
        >
          <option value="">全部数字员工</option>
          {employees.filter((e) => e.status === 'active').map((e) => (
            <option key={e.id} value={e.id}>
              {employeeDisplayName(e, e.id)}
            </option>
          ))}
        </select>
      </div>

      {loadError !== null && <div className={styles.chatError}>加载失败：{loadError}</div>}

      <div className={styles.rlistSection}>
        <div className={styles.rlistWrap}>
          <div className={`${styles.rlistTable} ${filtered.length > 0 ? styles.rlistWithPager : ''}`}>
            {/* 表头：与数据行同一套固定列模板 → 列严格对齐 */}
            <div className={`${styles.rlistRow} ${styles.rlistHeadRow}`}>
              <span className={styles.rlistCellName}>职责名称</span>
              <span className={styles.rlistCellEmp}>归属员工</span>
              <span className={styles.rlistCellRule}>触发规则</span>
              <span className={styles.rlistCellTime}>下次触发</span>
              <span className={styles.rlistCellRuns}>已唤醒</span>
              <span className={styles.rlistCellStatus}>状态</span>
              <span className={styles.rlistCellOps}>操作</span>
            </div>
            {rows === null && <div className={styles.boardState}>加载中…</div>}
            {rows !== null && filtered.length === 0 && (
              <div className={styles.boardState}>
                {rows.length === 0
                  ? '还没有常驻职责 —— 点左上角「＋ 创建职责」，给它一件没人发话也该自己办的事。'
                  : '当前筛选下没有匹配的职责。'}
              </div>
            )}
            {pageRows.map((r) => (
              <div key={r.id} className={styles.rlistRow}>
                <span className={styles.rlistCellName} title={r.name}>
                  <span className={styles.rlistNameText}>{r.name}</span>
                  <span className={styles.rlistBadge}>{r.triggerType === 'schedule' ? '定时' : '事件'}</span>
                </span>
                <span className={styles.rlistCellEmp} title={empName(r.employeeId)}>{empName(r.employeeId)}</span>
                <span className={styles.rlistCellRule} title={r.prompt !== '' ? `指令：${r.prompt}` : undefined}>
                  {describeFrequency(r)}
                </span>
                <span className={styles.rlistCellTime} title={r.nextRunAt === null ? '无计划时间' : `下次 ${formatNext(r.nextRunAt)}`}>
                  {r.triggerType === 'schedule' && r.enabled ? formatNext(r.nextRunAt) : '—'}
                </span>
                <span className={styles.rlistCellRuns} title={r.lastRunAt === null ? '还没被唤醒过' : `上次 ${formatNext(r.lastRunAt)}`}>
                  {r.runCount}
                </span>
                <span className={styles.rlistCellStatus}>
                  <span className={r.enabled ? styles.badgeActive : styles.badgeDisabled}>
                    {r.enabled ? '启用中' : '已暂停'}
                  </span>
                  {r.lastError !== null && (
                    <span className={styles.rlistErrMark} title={`上次执行失败：${r.lastError}`}>⚠</span>
                  )}
                </span>
                <span className={styles.rlistCellOps}>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={r.enabled}
                    aria-label={r.enabled ? '暂停' : '启用'}
                    title={r.enabled ? '暂停：不再按时叫醒它' : '启用：按规则叫醒它'}
                    disabled={busyId !== null}
                    className={r.enabled ? `${styles.rtSw} ${styles.rtSwOn}` : styles.rtSw}
                    onClick={() => void toggle(r)}
                  />
                  <button type="button" className={styles.chatSend} title="编辑这条职责" onClick={() => onOpenEdit(r)}>
                    编辑
                  </button>
                  <button type="button" className={styles.teamRemoveMember} title="删除这条职责（已发生的对话与结果保留）" onClick={() => setConfirmDel(r)}>
                    删除
                  </button>
                </span>
              </div>
            ))}
          </div>
        </div>
        {filtered.length > 0 && (
          <TaskPager
            page={safePage}
            pageCount={pageCount}
            size={size}
            sizeOptions={[10, 20, 50]}
            total={filtered.length}
            disabled={rows === null}
            onPageChange={setPage}
            onSizeChange={(n) => {
              setSize(n)
              setPage(1)
            }}
          />
        )}
      </div>

      {confirmDel !== null && (
        <ConfirmDialog
          title="删除常驻职责"
          description={
            <>
              确定删除职责「<strong>{confirmDel.name}</strong>」吗？
              只删这条职责定义，已发生的对话和执行结果都留在会话里。
            </>
          }
          confirmText="删除"
          danger
          onConfirm={() => void remove(confirmDel)}
          onCancel={() => setConfirmDel(null)}
        />
      )}
    </aside>
  )
}
