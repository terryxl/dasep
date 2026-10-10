/**
 * 全域数映 · 业务表单的**列表页**。
 *
 * 把一个 `RfFormFixture`（mock OpenAPI + 权限元数据 + 展示布局 + 假数据）编译成可渲染的列表页：
 *
 *   fixture.openapi ─derive→ ResourceSpec ─compose(+权限/布局)→ ResolvedView ─buildListView→ ListPageModel
 *                                                                                        ↓
 *                                                             DataListView（查询 / 按钮 / 列表 / 翻页）
 *
 * 与正式页面的差别只有一处：**数据是内存假数据**（渲染层不做取数，符合其契约）。
 * 翻页 / 排序 / 搜索 / 筛选 / 删除都在本地 `setState` 上兑现，意图流转会写日志便于观察。
 *
 * 版式：顶部「凭证管理」长条由本件自带 —— 标题靠左、**工具栏（导出 / 刷新 / 新建）靠右长在同一行**；
 * 因此 `DataListView` 走 `showHeader={false}`，不再重复一个标题行。
 *
 * 由 `ReflectMain` 以 `key={businessId}` 挂载，切换业务时本地状态自然重建。
 */

import { useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { buildListView, compose, deriveFromOpenApiDocument } from 'dasep-common/schema'
import type { SortSpec, UiActionModel, UiIntent } from 'dasep-common/schema'
import { fixtureToViewConfig, type RfFormFixture } from '../../../data/reflect-forms/index.ts'
import DataListView from '../data-view/DataListView.tsx'
import ViewActions from '../data-view/ViewActions.tsx'
import type { QueryPatch, ViewActionContext } from '../data-view/types.ts'
import { resolveActionIntent } from '../../schema-form/intent.ts'
import { ICONS } from '../icons'
import { uiLogger } from '../../dsh/log.ts'
import lb from '../../styles/library.module.scss'
import styles from '../../styles/reflect-view.module.scss'

const log = uiLogger('dasep-ui.reflect')

/** 本地列表状态（**替代取数**：真实场景由宿主取数桥维护）。 */
interface ListState {
    page: number
    size: number
    sort: SortSpec | null
    search: string
    filters: Record<string, unknown>
    selection: readonly (string | number)[]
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

export default function ReflectFormView({
    fixture,
    title,
    icon = 'filetext',
    headerExtra,
}: {
    fixture: RfFormFixture
    /** 顶部标题（缺省取编译出的视图标题） */
    title?: string
    /** 顶部标题图标（取 `ICONS` 的键） */
    icon?: string
    /** 顶部工具栏右侧的附加内容（如将来的「列表 / 详情 / 表单」切换） */
    headerExtra?: ReactNode
}) {
    // 编译链：全部纯函数、零 IO，结果只随 fixture 变
    const compiled = useMemo(() => {
        const spec = deriveFromOpenApiDocument(fixture.openapi, { serverId: fixture.businessId })[0]
        if (!spec) return undefined
        return { spec, view: compose(spec, fixtureToViewConfig(fixture, spec.id)) }
    }, [fixture])

    const [rows, setRows] = useState<readonly Readonly<Record<string, unknown>>[]>(() => fixture.rows)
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
        return buildListView(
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
    }, [compiled, rows, state])

    if (!compiled || !pageModel) {
        return (
            <div className={styles.empty}>
                <span className={styles.emptyTitle}>这份契约还没编译出视图</span>
                <span className={styles.emptyHint}>
                    业务 {fixture.businessId} 的 mock OpenAPI 没有产出资源（检查是否含 paths）。
                </span>
            </div>
        )
    }

    const primaryKey = compiled.view.primaryKey

    const remove = (ids: readonly (string | number)[]) => {
        if (ids.length === 0) return
        const keys = new Set(ids.map(String))
        setRows((prev) => prev.filter((row) => !keys.has(String(row[primaryKey] ?? ''))))
        setState((prev) => ({ ...prev, selection: [] }))
    }

    const handleIntent = (intent: UiIntent, context: ViewActionContext) => {
        log.info('reflect 意图', {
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
            case 'delete': {
                const target = intent.id ?? asId(context.record?.[primaryKey])
                if (target !== undefined) remove([target])
                break
            }
            case 'batch-delete':
                remove(intent.ids ?? context.selection ?? [])
                break
            // 详情 / 表单视图本轮不在范围内（只做列表页），先留日志，不静默
            case 'detail':
            case 'create':
            case 'update':
            case 'cancel':
            case 'custom':
            case 'navigate':
            default:
                log.info('reflect 该意图暂无对应视图（本轮只做列表页）', {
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

    return (
        <div className={styles.host}>
            {/* 顶部长条：标题靠左，工具栏（导出 / 刷新 / 新建）靠右长在同一行 */}
            <div className={lb.lbTopCard}>
                <div className={lb.lbNameStatic}>
                    <span className={lb.lbNameBtnIc}>{ICONS[icon]}</span>
                    <span className={lb.lbNameText}>{title ?? pageModel.title}</span>
                </div>
                <span className={styles.topActions}>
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
        </div>
    )
}
