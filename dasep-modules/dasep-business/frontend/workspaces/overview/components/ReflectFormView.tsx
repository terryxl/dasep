/**
 * 全域数映 · 业务表单的**列表页**。
 *
 * 把一个 `RfFormFixture`（mock OpenAPI + 权限元数据 + 展示布局 + 假数据）编译成可渲染的列表页：
 *
 *   SPECS[viewId] ─compose(+授权 ∩ 本地布局)→ ResolvedView ─build*View→ PageModel
 *                                                                                        ↓
 *                                                             列表 / 详情 / 表单（Schema*）
 *
 * 与正式页面的差别只有一处：**数据是内存假数据**（渲染层不做取数，符合其契约）。
 * 翻页 / 排序 / 搜索 / 筛选 / 删除都在本地 `setState` 上兑现；**新建 / 编辑**用 `SchemaForm`
 * （一行一个字段）渲染，提交后直接改本地行，不落库；**导出**走 `custom/export` → CSV 下载。
 * 意图流转会写日志便于观察。
 *
 * 版式：顶部「凭证管理」长条由本件自带 —— 标题靠左、**工具栏（导出 / 新建）靠右长在同一行**；
 * 因此 `DataListView` 走 `showHeader={false}`，不再重复一个标题行。
 *
 * 由 `ReflectMain` 以 `key={businessId}` 挂载，切换业务时本地状态自然重建。
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { buildDetailView, buildFormView, buildListView, compose, type ResolvedColumn, type SortSpec, type UiActionModel, type UiIntent, getDefaultLogger, type ILogger } from '@dasep-ai/common'
import { fixtureToViewConfig, type RfFormFixture } from '../data/reflect-forms/index.ts'
import { businessAccess, findView, scopeLabel, specOfViewId } from '../data/reflect.ts'
import { connectorDisplayNameOf, viewOfBusiness } from '../data/permission-catalog.ts'
import { DataListView, SchemaDetail, SchemaForm, ViewActions, ConfirmDialog, type QueryPatch, type ViewActionContext, type QuoteAskPayload, type QuoteAskRefData, resolveActionIntent, useTableDataVersion, ICONS, toast } from '@dasep-ai/component'
// 「引用提问」交接载荷（统一信封 + 分支内容，见 store/quoteAsk.ts）
import { createRpcClient, type ReflectActionDto } from '../services/client.ts'
import lb from '../styles/library.module.scss'
import styles from '../styles/reflect-view.module.scss'

const log = getDefaultLogger('dasep-ui.reflect')

/**
 * RPC 单例（**模块级**，不在组件体内新建 —— 每次新建会连带建一条流客户端）。
 *
 * 列表行必须经它取：工具 / 审批的写操作发生在 **DSH 进程**，浏览器这份 fixture 是另一个内存，
 * 直接读 fixture 就会出现「审批通过了但列表没变」。
 */
const client = createRpcClient()

/** 本地列表状态（**替代取数**：真实场景由宿主取数桥维护）。 */
interface ListState {
    page: number
    size: number
    sort: SortSpec | null
    search: string
    filters: Record<string, unknown>
    selection: readonly (string | number)[]
}

/** 编辑 / 新建表单状态（**内存版**：提交直接改本地行，不落库）。 */
interface FormState {
    mode: 'create' | 'edit'
    /** 编辑态的记录主键，用于提交时定位行 */
    recordId?: string | number
    /** 编辑态的来源行 —— 取消时退回「查看页」用 */
    record?: Readonly<Record<string, unknown>>
    /** 当前表单值（受控，逐字段回写） */
    values: Record<string, unknown>
    dirty: boolean
}

/**
 * 内存版「查询」—— 与宿主该做的事一一对应（搜索 / 筛选 / 排序 / 分页），
 * 只是把远端换成内存数组，好让「渲染层不取数」这条契约在本地也能跑通。
 */
function localQuery(
    rows: readonly Readonly<Record<string, unknown>>[],
    state: ListState,
    searchFields: readonly string[],
): { rows: Readonly<Record<string, unknown>>[]; total: number } {
    let out: readonly Readonly<Record<string, unknown>>[] = rows

    const kw = state.search.trim().toLowerCase()
    if (kw !== '') {
        out = out.filter((row) => searchFields.some((field) => String(row[field] ?? '').toLowerCase().includes(kw)))
    }

    for (const [key, value] of Object.entries(state.filters)) {
        if (value === undefined || value === '') continue
        out = out.filter((row) => String(row[key] ?? '') === String(value))
    }

    if (state.sort) {
        const { field, dir } = state.sort
        out = [...out].sort((a, b) => {
            const left = a[field] as string | number | undefined
            const right = b[field] as string | number | undefined
            if (left === right) return 0
            if (left === undefined) return -1
            if (right === undefined) return 1
            const compared = left < right ? -1 : 1
            return dir === 'asc' ? compared : -compared
        })
    }

    const total = out.length
    const start = Math.max(0, (state.page - 1) * state.size)
    return { rows: out.slice(start, start + state.size), total }
}

function asId(value: unknown): string | number | undefined {
    if (typeof value === 'string' || typeof value === 'number') return value
    return undefined
}

// ──────────────────────────────────────────────────────────── CSV 导出（下载）

/** 单元格 → 纯文本：枚举出 label（如 记→记账凭证），其余原样字符串化。 */
function cellText(column: ResolvedColumn, value: unknown): string {
    if (value === null || value === undefined) return ''
    const option = column.spec.enum?.find((o) => String(o.value) === String(value))
    return option !== undefined ? (option.label ?? String(value)) : String(value)
}

/** CSV 单元：在 {@link cellText} 基础上按 RFC 4180 加引号（含逗号 / 引号 / 换行时包裹，内部引号翻倍）。 */
function csvCell(column: ResolvedColumn, value: unknown): string {
    const text = cellText(column, value)
    if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`
    return text
}

/** 组装 CSV 文本：UTF-8 带 BOM 表头 + 数据行（供另存 / 浏览器下载共用）。 */
function buildCsv(columns: readonly ResolvedColumn[], rows: readonly Readonly<Record<string, unknown>>[]): string {
    const head = columns.map((column) => `"${(column.label ?? column.name).replace(/"/g, '""')}"`).join(',')
    const body = rows.map((row) => columns.map((column) => csvCell(column, row[column.name])).join(',')).join('\r\n')
    return `\uFEFF${[head, body].filter(Boolean).join('\r\n')}`
}

/** 浏览器环境回退：Blob 直接下载（无系统「另存为」对话框）。 */
function downloadCsvBlob(filename: string, csv: string): void {
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    a.click()
    URL.revokeObjectURL(url)
}

/**
 * 导出当前可见行。
 * mock 阶段：浏览器 Blob 直接下载（Tauri「另存为」对话框属宿主协议，稍后接入后
 * 在此走 `invoke('plugin:dialog|save')` + `write_text_file`，本函数其余逻辑不变）。
 */
function exportRowsCsv(
    title: string,
    columns: readonly ResolvedColumn[],
    rows: readonly Readonly<Record<string, unknown>>[],
    log: ILogger,
): void {
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '')
    const filename = `${title}-${stamp}.csv`
    const csv = buildCsv(columns, rows)
    downloadCsvBlob(filename, csv)
    log.debug('reflect 导出（mock Blob 下载）', {
        op: 'export',
        where: 'reflect#exportRowsCsv',
        fields: { rows: rows.length, filename },
    })
}

/** 新建表单的预填值（取各字段 `defaultValue`）。 */
function defaultsOf(view: {
    form?: {
        groups: readonly { fields: readonly { name: string; defaultValue?: unknown }[] }[]
        createGroups?: readonly { fields: readonly { name: string; defaultValue?: unknown }[] }[]
    }
}): Record<string, unknown> {
    const values: Record<string, unknown> = {}
    // 新建态只填新建那套字段的默认值（编辑用的审计列不该预填进新建表单）
    for (const group of view.form?.createGroups ?? view.form?.groups ?? []) {
        for (const field of group.fields) {
            if (field.defaultValue !== undefined) values[field.name] = field.defaultValue
        }
    }
    return values
}

export default function ReflectFormView({
    fixture,
    viewId,
    title,
    icon = 'filetext',
    headerExtra,
    onQuoteAsk,
}: {
    fixture: RfFormFixture
    /** ★ 树叶子 id（= `ViewDescriptor.viewId`）—— 授权求值的键 */
    viewId: string
    /** 顶部标题（缺省取编译出的视图标题） */
    title?: string
    /** 顶部标题图标（取 `ICONS` 的键） */
    icon?: string
    /** 顶部工具栏右侧的附加内容（如将来的「列表 / 详情 / 表单」切换） */
    headerExtra?: ReactNode
    /**
     * 批量「引用提问」：把勾选的行交接给新建会话（登记 + 跳转由 `Reflect` 页统一做，
     * 见 `store/quoteAsk.ts`）。缺省时该动作只记一条日志。
     */
    onQuoteAsk?: (payload: QuoteAskPayload) => void
}) {
    /**
     * ★ **授权读面**（与左树**同源同版**）：能力闸门 / 字段级策略 / 数据范围都从这儿来。
     *
     * 见 `dasep-common` 的 `viewAccess()`；`data/reflect.ts#businessAccess()` 已按当前清单求值。
     * 按钮亮不亮看 `capabilities`，字段能不能改 / 可见 / 是否脱敏看 `fieldPolicy`。
     */
    const access = useMemo(() => businessAccess(viewId), [viewId])

    /**
     * 编译链：`ResourceSpec`（目录里的契约）→ `compose(+ 授权 ∩ 本地布局)` → `ResolvedView`。
     *
     * ★ `spec` 取自目录的 `specOfViewId(viewId)` —— **本组件不碰 openapi、也不自己调编译器**：
     * 契约是「云端 / 连接器侧」给的数据（§6.9.3），页面只负责把它和授权合起来。
     * 全部纯函数、零 IO，结果只随 viewId / 授权变。
     *
     * 列顺序 / 列名改在「设置 · 业务系统 · 显示设置」里调（写回契约），
     * 本页每次都吃目录里的最新口径（`ReflectPage` 挂载时重拉目录）。
     */
    const [rows, setRows] = useState<readonly Readonly<Record<string, unknown>>[]>(() => fixture.rows)
    /** 取数提示（真实目录未部署 / 请求失败时给一句人话；空 = 正常）。 */
    const [loadNote, setLoadNote] = useState("")
    /** 写操作提交中（防重复点） */
    const [saving, setSaving] = useState(false)
    /** 重拉列表的令牌：写成功 / 手工刷新后自增 */
    const [reloadToken, setReloadToken] = useState(0)
    const reload = () => setReloadToken((v) => v + 1)
    /** 非空 = 等用户确认删除（真实契约模式） */
    const [pendingDelete, setPendingDelete] = useState<string | number | null>(null)

    /** 本表单的 mock 表格坐标（`<connectorId>.<entity>`）—— 真实目录没有这一层，为 `undefined`。 */
    const table = useMemo(() => {
        const meta = viewOfBusiness(fixture.businessId)
        return meta === undefined ? undefined : `${meta.connectorId}.${meta.entity ?? meta.businessId}`
    }, [fixture.businessId])

    /**
     * 行数据以 **DSH 进程**为准（fixture 只作首帧占位，避免闪空白）。
     *
     * 两条取数路径（`services/client.ts` 注释有对照表）：
     * - mock 目录：`tableQuery('<connectorId>.<entity>')`；
     * - 真实目录（已提交契约）：`reflectQuery(viewId)` —— 后端按 viewId 找回 list op，
     *   用已部署连接器的 baseUrl / 凭据真发一次请求；未部署时给「先去生成工具」的提示。
     *
     * 两个重拉条件：切表单（`viewId` / `table` 变）、业务数据版本变（审批通过 / 其它写入后
     * `bumpTableData()`）。取不到就保留当前行 —— 取数失败不该让页面白屏。
     */
    const dataVersion = useTableDataVersion()

    /** 真实契约模式（没有 mock 表格坐标）：写操作要打到真实接口，而不是改内存行。 */
    const realMode = table === undefined

    /**
     * 关联字段的实时选项（`company_id` → 公司列表）。
     *
     * 契约里只有「这个字段的选项来自哪个接口」（`x-refs`，录制时用下拉选项对上的），
     * 表单每次打开都重新问后端要一次 → 业务系统里新建的公司立刻出现在下拉里。
     * 拿不到就保持普通输入框（不编关系、不用录制快照冒充）。
     *
     * ★ 必须排在 `realMode` 之后：依赖数组在渲染时求值，声明在前的 `const` 会撞 TDZ
     *   （`Cannot access 'realMode' before initialization`），页面直接白屏。
     */
    const [refEnums, setRefEnums] = useState<Record<string, readonly { value: string; label: string }[]>>({})
    useEffect(() => {
        if (!realMode) {
            setRefEnums({})
            return
        }
        let alive = true
        void (async () => {
            try {
                const res = await client.reflectRefOptions(viewId)
                if (!alive) return
                setRefEnums(res.options)
            } catch {
                if (alive) setRefEnums({})
            }
        })()
        return () => {
            alive = false
        }
    }, [realMode, viewId])

    const compiled = useMemo(() => {
        const base = specOfViewId(viewId)
        if (base === undefined) return undefined
        // 有关联字段的选项就把它当成枚举塞进 spec：`compose` 会据此把它渲染成下拉
        const withRefs =
            Object.keys(refEnums).length === 0
                ? base
                : {
                      ...base,
                      fields: base.fields.map((field) => {
                          const options = refEnums[field.name]
                          return options === undefined || options.length === 0
                              ? field
                              : { ...field, enum: options.map((o) => ({ value: o.value, label: o.label })) }
                      }),
                  }
        return { spec: withRefs, view: compose(withRefs, fixtureToViewConfig(fixture, withRefs.id, access)) }
    }, [fixture, viewId, access, refEnums])
    /** 契约里的页面功能按钮（新增 / 修改 / 删除）——没有的不会出现在列表上。 */
    const [actions, setActions] = useState<ReflectActionDto[]>([])
    useEffect(() => {
        if (!realMode) {
            setActions([])
            return
        }
        let alive = true
        void (async () => {
            try {
                const res = await client.reflectActions(viewId)
                if (alive) setActions(res.ops)
            } catch {
                if (alive) setActions([])
            }
        })()
        return () => {
            alive = false
        }
    }, [realMode, viewId])
    const createEnabled = actions.some((a) => a.kind === 'create' && !a.hidden)
    const updateEnabled = actions.some((a) => a.kind === 'update' && !a.hidden)
    const deleteEnabled = actions.some((a) => a.kind === 'delete' && !a.hidden)
    /**
     * ★ 2026-11-18：按钮清单来自部署清单（按路径前缀扫写接口），编辑表单来自契约里的
     * `create/update` op —— 两者可以不一致。表单建不出来时**必须**挡住入口：
     * 否则点「修改」只是把 `form` 设上、页面却渲染不出表单（看着「没反应」），
     * 而再点一次「新增 / 修改」就会拿默认值或原值直接提交给业务系统。
     */
    const formReady = compiled?.view.form !== undefined
    /**
     * 是否要显示「保存后需提交审核」那句提示。
     *
     * 本地模式整条审批链路直接放行（`backend/src/approval/dispatch.ts`：非 saas 部署
     * 一律 `verdict: 'allow'`，不建单也不裁决），所以本地压根不会有审核态——继续挂着那句
     * 话就是骗人。只有 `saas` 部署才显示。
     */
    const [reviewGated, setReviewGated] = useState(false)
    useEffect(() => {
        let alive = true
        void (async () => {
            try {
                const mode = await client.deploymentMode()
                if (alive) setReviewGated(mode === 'saas')
            } catch {
                if (alive) setReviewGated(false)
            }
        })()
        return () => {
            alive = false
        }
    }, [])
    /** 取数失败弹 toast：同一表单同一句话 6 秒内只弹一次（切表单 / 数据版本变化会重复触发取数）。 */
    const noteToastRef = useRef<{ key: string; at: number }>({ key: '', at: 0 })
    const notifyFailure = (message: string): void => {
        const key = `${viewId}|${message}`
        const now = Date.now()
        if (noteToastRef.current.key === key && now - noteToastRef.current.at < 6000) return
        noteToastRef.current = { key, at: now }
        toast(message, { kind: 'error' })
    }
    useEffect(() => {
        let alive = true
        const fail = (error: unknown): void => {
            log.debug('列表取数失败，保留本地行', {
                op: 'tableQuery',
                where: 'components/reflect/ReflectFormView.tsx#useEffect',
                fields: { table, viewId, error: error instanceof Error ? error.message : String(error) },
            })
        }

        if (table === undefined) {
            void (async () => {
                try {
                    const result = await client.reflectQuery(viewId, { limit: 200 })
                    if (!alive) return
                    if (result.rows.length > 0) {
                        setRows(result.rows)
                        setLoadNote("")
                    } else if (!result.deployed || result.error !== undefined) {
                        const note = result.error ?? "该系统还没生成工具"
                        setLoadNote(note)
                        notifyFailure(note)
                    }
                } catch (error) {
                    const note = error instanceof Error ? error.message : String(error)
                    if (alive) {
                        setLoadNote(note)
                        notifyFailure(note)
                    }
                    fail(error)
                }
            })()
            return () => {
                alive = false
            }
        }

        void (async () => {
            try {
                const result = await client.tableQuery(table, { limit: 200 })
                // 空结果（mock 阶段未接业务后端 / RPC 空返回）不覆盖：保留当前行（fixture 首帧），
                // 与注释「取不到就保留当前行、不白屏」一致 —— 只 catch 异常会漏掉「正常返回空数组」这种情况。
                if (alive && result.rows.length > 0) setRows(result.rows)
            } catch (error) {
                fail(error)
            }
        })()
        return () => {
            alive = false
        }
    }, [table, dataVersion, viewId, reloadToken])
    /** 非空 = 正在看这条记录的「查看页」，空 = 回到列表。 */
    const [viewing, setViewing] = useState<Readonly<Record<string, unknown>> | null>(null)
    /** 非空 = 正在「新建 / 编辑」的表单页；提交 / 取消后置空回到列表（编辑可退回查看页）。 */
    const [form, setForm] = useState<FormState | null>(null)
    const [state, setState] = useState<ListState>(() => ({
        page: 1,
        size: compiled?.view.list?.pageSize ?? 10,
        sort: compiled?.view.list?.defaultSort ?? null,
        search: '',
        filters: {},
        selection: [],
    }))

    const pageModel = useMemo(() => {
        if (!compiled) return undefined
        const searchFields = (compiled.view.list?.searchable ?? []).map((field) => field.name)
        const { rows: pageRows, total } = localQuery(rows, state, searchFields)
        const built = buildListView(
            compiled.view,
            { items: pageRows, total },
            {
                page: state.page,
                size: state.size,
                sort: state.sort,
                search: state.search,
                filters: state.filters,
                selection: state.selection,
                total,
            },
        )
        // 真实契约模式：把契约里真有的写能力挂到工具栏 / 行尾（缺哪个就不出哪个）
        if (!realMode) return built
        const toolbar = [...built.toolbar]
        /** 表单建不出来时按钮照旧出，但明确置灰 + 写明原因，别让用户点了像「没反应」。 */
        const noFormReason = '这份契约没有生成编辑表单：录制时没采到弹窗字段，重录一次即可'
        if (createEnabled && !toolbar.some((a) => a.intent.kind === 'create')) {
            toolbar.unshift({
                id: 'create',
                label: '新增',
                intent: { kind: 'create' },
                variant: 'primary',
                disabled: !formReady,
                ...(formReady ? {} : { disabledReason: noFormReason }),
            })
        } else if (!createEnabled) {
            for (let i = toolbar.length - 1; i >= 0; i -= 1) if (toolbar[i].intent.kind === 'create') toolbar.splice(i, 1)
        }
        const rowActions = [...built.rowActions]
        if (updateEnabled && !rowActions.some((a) => a.id === 'edit')) {
            rowActions.push({
                id: 'edit',
                label: '修改',
                intent: { kind: 'update' },
                variant: 'default',
                bind: 'record',
                disabled: !formReady,
                ...(formReady ? {} : { disabledReason: noFormReason }),
            })
        }
        if (deleteEnabled && !rowActions.some((a) => a.id === 'delete')) {
            rowActions.push({ id: 'delete', label: '删除', intent: { kind: 'delete' }, variant: 'danger', bind: 'record', disabled: false })
        }
        return { ...built, toolbar, rowActions }
    }, [compiled, rows, state, realMode, createEnabled, updateEnabled, deleteEnabled, formReady])

    /** 查看页模型：有选中的记录、且该资源有 detail 视图时才建（否则 buildDetailView 会抛）。 */
    const detailModel = useMemo(() => {
        if (!compiled || !viewing || !compiled.view.detail) return undefined
        return buildDetailView(compiled.view, viewing)
    }, [compiled, viewing])

    /** 表单页模型：新建 / 编辑共用 `buildFormView`（mode 决定提交意图与标题）。 */
    const formModel = useMemo(() => {
        if (!compiled || !form || !compiled.view.form) return undefined
        return buildFormView(compiled.view, form.mode, form.values, {
            recordId: form.recordId,
            dirty: form.dirty,
        })
    }, [compiled, form])

    /**
     * 自愈：`form` 有值但表单视图建不出来（契约缺 create/update）时，界面其实还停在列表页，
     * 这时再点「新增 / 修改」就会拿默认值或原值直接提交 —— 一律清掉，让状态和界面回到一致。
     */
    useEffect(() => {
        if (form !== null && formModel === undefined) {
            log.warn('表单状态存在但视图建不出来，已清空', {
                op: 'form.reset',
                where: 'ReflectFormView#effect',
                fields: { viewId, mode: form.mode },
            })
            setForm(null)
        }
    }, [form, formModel, viewId])

    // ★ 授权里没有 `list` 闸门 ⇒ 不渲染列表页（正常情况这种表单根本不出现在左树里）
    if (!access.capabilities.includes('list')) {
        return (
            <div className={styles.empty}>
                <span className={styles.emptyTitle}>没有查询权限</span>
                <span className={styles.emptyHint}>
                    「{title ?? viewId}」未授权「查询」能力（或被显式拒绝），右侧不渲染列表页。
                </span>
            </div>
        )
    }

    if (!compiled || !pageModel) {
        return (
            <div className={styles.empty}>
                <span className={styles.emptyTitle}>这份契约还没备好</span>
                <span className={styles.emptyHint}>
                    目录里找不到 {viewId} 的 ResourceSpec（检查 data/permission-catalog.ts 是否备了带 fixture 的种子）。
                </span>
            </div>
        )
    }

    const primaryKey = compiled.view.primaryKey

    /**
     * 删除：真实契约模式下去调契约里的 delete 接口（`id` 由后端按路径参数名补位），
     * 成功后再重拉一次列表；本地 mock 模式仍然只改内存行。
     */
    const remove = async (ids: readonly (string | number)[]) => {
        if (ids.length === 0) return
        if (realMode && deleteEnabled) {
            const failed: string[] = []
            const tickets: string[] = []
            for (const id of ids) {
                try {
                    const res = await client.reflectCall(viewId, 'delete', { id })
                    // 命中审批 = **已建单**，不是失败（`ok` 为 false 只是因为本次没发上游请求）
                    if (res.pending === true) {
                        tickets.push(res.ticketCode ?? res.taskId ?? '')
                        continue
                    }
                    if (!res.ok) failed.push(res.error ?? `HTTP ${res.status}`)
                } catch (e) {
                    failed.push(String((e as Error)?.message ?? e))
                }
            }
            if (failed.length > 0) {
                toast(`删除失败：${failed[0]}`, { kind: 'error' })
                return
            }
            if (tickets.length > 0) {
                // 一条或多条统一文案：单号给人看，让他去「审批中心」批，不要重试
                const codes = tickets.filter((t) => t !== '')
                toast(
                    ids.length > 1 && codes.length > 1
                        ? `已提交审核 ${codes.length} 条，待审批：${codes.join('、')}`
                        : `已提交审核（单号 ${codes[0] ?? '见审批中心'}），通过后自动执行`,
                    { kind: 'info', duration: 7000 },
                )
                setState((prev) => ({ ...prev, selection: [] }))
                reload()
                return
            }
            toast(ids.length > 1 ? `已删除 ${ids.length} 条` : '已删除', { kind: 'success' })
            setState((prev) => ({ ...prev, selection: [] }))
            reload()
            return
        }
        const keys = new Set(ids.map(String))
        setRows((prev) => prev.filter((row) => !keys.has(String(row[primaryKey] ?? ''))))
        setState((prev) => ({ ...prev, selection: [] }))
    }

    /** 打开「编辑」：值来自当前行；取消时回到该行的查看页。 */
    const openEdit = (record: Readonly<Record<string, unknown>>) => {
        if (!formReady) {
            log.warn('契约里没有编辑表单，忽略行内「修改」', {
                op: 'form.missing',
                where: 'ReflectFormView#openEdit',
                fields: { viewId },
            })
            toast('这份契约没有生成编辑表单（录制时没采到弹窗字段，重录一次即可）', { kind: 'error' })
            return
        }
        setViewing(null)
        setForm({ mode: 'edit', recordId: asId(record[primaryKey]), record, values: { ...record }, dirty: false })
    }

    /** 打开「新建」：值取各字段默认值（缺省为空）。 */
    const openCreate = () => {
        if (!formReady) {
            log.warn('契约里没有新建表单，忽略「新增」', {
                op: 'form.missing',
                where: 'ReflectFormView#openCreate',
                fields: { viewId },
            })
            toast('这份契约没有生成新建表单（录制时没采到弹窗字段，重录一次即可）', { kind: 'error' })
            return
        }
        setViewing(null)
        setForm({ mode: 'create', values: defaultsOf(compiled.view), dirty: false })
    }

    /** 保存「编辑」：真实契约模式调 update（带主键 + 整行作为 body）；mock 模式只换本地行。 */
    const submitEdit = (values: Record<string, unknown>) => {
        const key = form?.recordId
        if (key === undefined) return
        // 没有表单视图就不该走到提交（防「状态还在、界面渲染不出来时被误提交」）
        if (!formReady) return
        if (realMode && updateEnabled) {
            void (async () => {
                try {
                    setSaving(true)
                    const res = await client.reflectCall(viewId, 'update', { id: key, body: values })
                    if (res.pending === true) {
                        // 已建单：不刷新列表（上游还没变），但要清表单并如实告知
                        toast(`已提交审核（单号 ${res.ticketCode ?? res.taskId ?? '见审批中心'}），通过后自动生效`, {
                            kind: 'info',
                            duration: 7000,
                        })
                        setForm(null)
                        setViewing(null)
                        return
                    }
                    if (!res.ok) {
                        toast(`修改失败：${res.error ?? `HTTP ${res.status}`}`, { kind: 'error' })
                        return
                    }
                    toast('已提交修改', { kind: 'success' })
                    setForm(null)
                    setViewing(null)
                    reload()
                } catch (e) {
                    toast(`修改失败：${String((e as Error)?.message ?? e)}`, { kind: 'error' })
                } finally {
                    setSaving(false)
                }
            })()
            return
        }
        setRows((prev) =>
            prev.map((row) => (String(row[primaryKey]) === String(key) ? { ...row, ...values } : row)),
        )
        setForm(null)
        setViewing(null)
    }

    /** 保存「新建」：真实契约模式调 add/create；mock 模式补一个临时 id。 */
    const submitCreate = (values: Record<string, unknown>) => {
        if (!formReady) return
        if (realMode && createEnabled) {
            void (async () => {
                try {
                    setSaving(true)
                    const res = await client.reflectCall(viewId, 'create', { body: values })
                    if (res.pending === true) {
                        toast(`已提交审核（单号 ${res.ticketCode ?? res.taskId ?? '见审批中心'}），通过后自动生效`, {
                            kind: 'info',
                            duration: 7000,
                        })
                        setForm(null)
                        setViewing(null)
                        return
                    }
                    if (!res.ok) {
                        toast(`新增失败：${res.error ?? `HTTP ${res.status}`}`, { kind: 'error' })
                        return
                    }
                    toast('已提交新增', { kind: 'success' })
                    setForm(null)
                    setViewing(null)
                    reload()
                } catch (e) {
                    toast(`新增失败：${String((e as Error)?.message ?? e)}`, { kind: 'error' })
                } finally {
                    setSaving(false)
                }
            })()
            return
        }
        const id = asId(values[primaryKey]) ?? `NEW-${Date.now()}`
        setRows((prev) => [...prev, { ...values, [primaryKey]: id }])
        setForm(null)
        setViewing(null)
    }

    /** 关闭表单：编辑态退回该行的查看页，新建态回列表。 */
    const closeForm = () => {
        const backTo = form?.mode === 'edit' ? form.record ?? null : null
        setForm(null)
        setViewing(backTo)
    }

    /** 字段值变更：回写受控状态（`dirty` 置真），`SchemaForm` 靠重建后的模型呈现。 */
    const handleFieldChange = (name: string, value: unknown) => {
        setForm((prev) => (prev ? { ...prev, values: { ...prev.values, [name]: value }, dirty: true } : prev))
    }

    /** 导出：按当前「搜索 + 筛选」口径导出可见行（分页外全量）→「另存为」对话框（Tauri）/ 浏览器下载。 */
    const exportRows = () => {
        const searchFields = (compiled.view.list?.searchable ?? []).map((field) => field.name)
        const { rows: filtered } = localQuery(rows, state, searchFields)
        exportRowsCsv(pageModel.title, pageModel.columns, filtered, log)
    }

    /**
     * 批量「引用提问」：把勾选的行渲染成「一行一条」的文本，交接给聊天页。
     *
     * 行内键值**在这里**转成显示文案 —— 只有本件认识列定义与枚举（见 `cellText`）；
     * 交接载荷只带渲染结果 + **结构化定位**（`ref.data`：业务系统 code / 类别 / 模块 code /
     * 表单 code / 主键 ids），接收侧（聊天页 / 模型 / 审批归一）不必认识 schema。
     */
    const quoteSelection = (context: ViewActionContext) => {
        const ids = context.selection ?? state.selection
        if (ids.length === 0) return
        const keys = new Set(ids.map(String))
        // 按**表格当前顺序**取行（不是勾选顺序）：与用户看到的列表一致
        const picked = rows.filter((row) => keys.has(String(row[primaryKey] ?? '')))
        const lines = picked.map((row, index) => {
            const cells = pageModel.columns
                .map((column) => `${column.label}：${cellText(column, row[column.name]).replace(/\s*\n\s*/g, ' ')}`)
                .join('；')
            return `${index + 1}. ${cells}`
        })
        // 结构化定位与权限目录同源（`viewOfBusiness` → connectorId / moduleId / entity）；
        // 真实目录（P3）没有 mock 元数据，改用树节点归属，`form` 写 viewId 与 `#` 引用同口径。
        const meta = viewOfBusiness(fixture.businessId)
        const located = findView(viewId)
        const refData: QuoteAskRefData = {
            system: meta?.connectorId ?? located?.system.connectorId ?? fixture.businessId,
            kind: 'operation',
            module: meta?.moduleId ?? located?.module?.moduleId ?? '',
            form: meta?.entity ?? meta?.businessId ?? viewId,
            ids: ids.map(String),
        }
        log.info('引用提问（选中行 → 新建会话）', {
            op: 'quote-ask',
            where: 'ReflectFormView#quoteSelection',
            fields: { businessId: fixture.businessId, selected: ids.length, rendered: lines.length },
        })
        onQuoteAsk?.({
            source: 'reflect',
            kind: 'records',
            ref: { businessId: fixture.businessId, data: refData },
            data: { title: title ?? pageModel.title, lines },
            // 抬头中间那段「三方系统名」= 左树显示名（instanceName，如「用友 ERP（生产）」），
            // 从目录字段反查、不另起名：同一张表单在多个系统里都有，只写表单名看不出数据来源
            extra: { systemName: connectorDisplayNameOf(refData.system) ?? located?.system.instanceName },
        })
    }

    /** 数据范围人话（缺省不显示：目录没给 / 未授权都算「未声明」）。 */
    const scope = scopeLabel(access.dataScope)

    const handleIntent = (intent: UiIntent, context: ViewActionContext) => {
        log.debug('reflect 意图', {
            op: 'intent',
            where: 'ReflectFormView#handleIntent',
            fields: { kind: intent.kind, businessId: fixture.businessId },
        })
        switch (intent.kind) {
            case 'list':
                setState((prev) => ({
                    page: intent.page ?? prev.page,
                    size: intent.size ?? prev.size,
                    // `null` = 清空排序；`undefined`（未带）= 保持
                    sort: intent.sort !== undefined ? intent.sort : prev.sort,
                    search: intent.search ?? prev.search,
                    filters: (intent.filters as Record<string, unknown> | undefined) ?? prev.filters,
                    selection: prev.selection,
                }))
                break
            case 'detail': {
                // 行内「查看」带的是当前行（`bind: 'record'`）；兜底再按主键在本地行里找
                const target = intent.id ?? asId(context.record?.[primaryKey])
                const record =
                    context.record ??
                    (target !== undefined ? rows.find((row) => String(row[primaryKey]) === String(target)) : undefined)
                if (record) setViewing(record)
                break
            }
            case 'update':
                /**
                 * ⚠️ 用「有没有 `context.record`」区分行内动作和表单动作，别用 `form` 是否存在：
                 * 编辑表单开着的时候再点一次行内「修改」，曾经会被当成「保存」直接提交 ——
                 * 用户只是想把编辑页打开，结果什么都没改就写进业务系统了。
                 * 行内 / 查看页的「编辑」永远只负责打开表单；只有表单自己的「保存」才提交。
                 */
                if (context.record !== undefined) {
                    // 编辑页已经开着：这次点击忽略（既不能提交，也不能拿原值把正在改的内容覆盖掉）
                    if (form !== null) {
                        log.info('编辑页已打开，忽略重复的行内「修改」', {
                            op: 'intent.ignore',
                            where: 'ReflectFormView#handleIntent',
                            fields: { mode: form.mode, recordId: String(form.recordId ?? '') },
                        })
                        break
                    }
                    openEdit(context.record)
                } else if (form) {
                    if (!saving) submitEdit(form.values)
                } else {
                    const target = intent.id ?? asId(context.record?.[primaryKey])
                    const record =
                        target !== undefined ? rows.find((row) => String(row[primaryKey]) === String(target)) : undefined
                    if (record) openEdit(record)
                }
                break
            case 'create':
                if (form) {
                    // 表单「保存」：新建态提交
                    submitCreate(form.values)
                } else {
                    // 工具栏「新建」：打开新建表单
                    openCreate()
                }
                break
            case 'cancel':
                // 表单「取消」；无表单时（查看页「返回」）退到列表
                if (form) closeForm()
                else setViewing(null)
                break
            case 'delete': {
                const target = intent.id ?? asId(context.record?.[primaryKey])
                if (target !== undefined) {
                    // 真实契约模式：删除是不可撤销的写操作，先二次确认；mock 模式维持原来的直接删
                    if (realMode && deleteEnabled) setPendingDelete(target)
                    else void remove([target])
                }
                setViewing(null)
                break
            }
            case 'custom': {
                if (intent.actionId === 'export') {
                    exportRows()
                    break
                }
                // 批量条「引用提问」：选中行 → 新建会话（引用条）
                if (intent.actionId === 'quote') {
                    quoteSelection(context)
                    break
                }
                log.debug('reflect 该自定义动作暂无对应实现', {
                    op: 'intent.unhandled',
                    where: 'ReflectFormView#handleIntent',
                    fields: { actionId: intent.actionId, businessId: fixture.businessId },
                })
                break
            }
            case 'navigate':
            default:
                log.debug('reflect 该意图暂无对应视图', {
                    op: 'intent.unhandled',
                    where: 'ReflectFormView#handleIntent',
                    fields: { kind: intent.kind, businessId: fixture.businessId },
                })
                break
        }
    }

    const applyQuery = (patch: QueryPatch) => {
        setState((prev) => ({ ...prev, page: 1, search: patch.search ?? '', filters: patch.filters }))
    }
    const resetQuery = () => setState((prev) => ({ ...prev, page: 1, search: '', filters: {} }))

    /** 顶部工具栏按钮 → 意图（与列表页头部同口径：用当前选择集补上下文）。 */
    const headContext: ViewActionContext = { selection: pageModel.selection, rowKey: pageModel.rowKey }
    const fireHead = (action: UiActionModel) => handleIntent(resolveActionIntent(action, headContext), headContext)

    /** 编辑保存按钮下方的常驻高亮提示（`SchemaForm` 已按 `.form-notice` 高亮排版，只给文案）。
     *  本地模式没有审批，不显示（会按部署形态自动判断）。 */
    const reviewNote: ReactNode =
        reviewGated
            ? form?.mode === 'edit'
                ? '本次修改保存后需提交审核，审核通过后才会正式生效；审核期间原单据不受影响。'
                : '保存后单据进入待审核状态，审核通过后才会正式生效。'
            : undefined

    return (
        <div className={styles.host} data-selectable>
            {formModel ? (
                /* 编辑 / 新建：一行一个字段（标签靠左、控件靠右），透明底 + 行间细线；
                   保存 / 取消 + 「需提交审核」高亮提示上移到标题右侧（actionPlacement=header） */
                <SchemaForm
                    model={formModel}
                    onIntent={handleIntent}
                    onFieldChange={handleFieldChange}
                    layout="rows"
                    texts={compiled.view.texts}
                    footerNote={reviewNote}
                    actionsPlacement="header"
                    className={styles.fill}
                />
            ) : detailModel ? (
                /* 查看页：一行一个属性（名称 值），整块固定高度、超出滚动；自带返回 / 编辑 / 删除 */
                <SchemaDetail
                    model={detailModel}
                    onIntent={handleIntent}
                    layout="rows"
                    texts={compiled.view.texts}
                    className={styles.fill}
                />
            ) : (
                <>
                    {/* 顶部长条：标题靠左，工具栏（导出 / 新建）靠右长在同一行 */}
                    <div className={lb.lbTopCard}>
                        <div className={lb.lbNameStatic}>
                            <span className={lb.lbNameBtnIc}>{ICONS[icon]}</span>
                            <span className={lb.lbNameText}>{title ?? pageModel.title}</span>
                        </div>
                        <span className={styles.topActions}>
                            {/* 真实目录取数提示（未部署连接器 / HTTP 失败）：悬停看原因，别静默空表 */}
                            {loadNote !== '' && (
                                <span className={styles.scopeChip} title={loadNote}>
                                    未取到数据
                                </span>
                            )}
                            {/* 授权侧的数据范围（人话）—— 让「我看到的为什么只有这些」可见 */}
                            {scope !== undefined && (
                                <span className={styles.scopeChip} title="数据范围（授权 dataScope）">
                                    {scope}
                                </span>
                            )}
                            <ViewActions actions={pageModel.toolbar} onAction={fireHead} />
                            {headerExtra}
                        </span>
                    </div>

                    <DataListView
                        model={pageModel}
                        onIntent={handleIntent}
                        /* 手动查询模式：出「查询 / 重置」按钮，符合凭证簿这类 ERP 的习惯 */
                        onApply={applyQuery}
                        onReset={resetQuery}
                        onSelectionChange={(ids) => setState((prev) => ({ ...prev, selection: ids }))}
                        texts={compiled.view.texts}
                        /* 标题 + 工具栏已上提到顶部长条，这里不再重复渲染头部 */
                        showHeader={false}
                        className={styles.fill}
                    />
                </>
            )}
            {pendingDelete !== null && (
                <ConfirmDialog
                    title="删除这条记录？"
                    description={
                        <>
                            <p>这会直接调用契约里的删除接口，<b>真实删除业务系统里的数据，不可撤销</b>。</p>
                            <p>主键：{String(pendingDelete)}</p>
                        </>
                    }
                    confirmText="删除"
                    danger
                    onConfirm={() => {
                        const target = pendingDelete
                        setPendingDelete(null)
                        void remove([target])
                    }}
                    onCancel={() => setPendingDelete(null)}
                />
            )}
        </div>
    )
}
