/**
 * 意图解析（纯函数，零 React）—— 把 `PageModel` 里的动作补成可直接执行的 `UiIntent`。
 *
 * 这是「JSON 里不能有函数」这条约束的落地处：`PageModel` 只带意图，渲染层在执行时
 * 用当前上下文（行 / 选择集）补齐 id，再交给宿主的 `onIntent`。
 */

import { DEFAULT_ID_FIELD, evaluateVisibleWhen, type UiActionModel, type UiIntent } from '@dasep-ai/common'
import type { ViewActionContext } from './types.ts'
import { getDefaultLogger } from '@dasep-ai/common'

const log = getDefaultLogger("dasep-ui.schema-intent")

/** 默认主键字段名 —— 复用 `dasep-common` 的同名常量，避免重复导出撞车（TS2308）。 */
export { DEFAULT_ID_FIELD }

/** 从一条记录里按主键取值；非 `string | number` 一律视作「无 id」。 */
export function recordId(
    record: Readonly<Record<string, unknown>> | undefined,
    rowKey: string = DEFAULT_ID_FIELD,
): string | number | undefined {
    if (!record) return undefined
    const value = record[rowKey]
    return typeof value === 'string' || typeof value === 'number' ? value : undefined
}

/**
 * 把动作补成可直接执行的意图。
 *
 * 只有 `bind === 'record'`（行内动作）才补 id —— 工具栏 / 表单动作的 id 由构建器直接填好了。
 * 取不到 id 时**原样返回**（退化成「不带 id 的意图」），不抛错：宿主通常会把它当作「未指定目标」。
 */
export function resolveActionIntent(action: UiActionModel, context: ViewActionContext = {}): UiIntent {
    const intent = action.intent
    if (action.bind !== 'record') return intent

    const id = recordId(context.record, context.rowKey ?? DEFAULT_ID_FIELD)
    if (id === undefined) {
        log.warn("行内动作取不到记录 id，回退无 id 意图", { op: "resolve-intent", where: "schema-form/intent.ts#resolveActionIntent", fields: { actionId: action.id, bind: action.bind } })
        return intent
    }

    switch (intent.kind) {
        case 'detail':
        case 'update':
        case 'delete':
        case 'custom':
            return { ...intent, id }
        default:
            return intent
    }
}

/**
 * 动作在当前行是否可见。
 *
 * `visibleWhen` 缺省恒可见；表达式语法见 `dasep-common` 的 `evaluateVisibleWhen`
 * （不认识的语法 fail-open，真正的权限闸门是 `capabilities`）。
 */
export function isActionVisible(
    action: UiActionModel,
    record?: Readonly<Record<string, unknown>>,
): boolean {
    if (action.visibleWhen === undefined) return true
    return evaluateVisibleWhen(action.visibleWhen, record ?? {})
}

/** 行是否勾选。`id` 取不到时恒 false。 */
export function isSelected(
    selection: readonly (string | number)[] | undefined,
    id: string | number | undefined,
): boolean {
    if (id === undefined || !selection || selection.length === 0) return false
    return selection.some((item) => item === id || String(item) === String(id))
}

/**
 * 切换某行的勾选态，返回新的选择集（保持原有顺序，新勾选的追加到末尾）。
 * 只负责「一行」的增删；全选 / 反选在表格组件里按当前页 id 集合调用。
 */
export function toggleSelection(
    selection: readonly (string | number)[],
    id: string | number,
    checked: boolean,
): (string | number)[] {
    const without = selection.filter((item) => String(item) !== String(id))
    return checked ? [...without, id] : without
}
