/**
 * 表单控件注册表 —— `WidgetKind` → 组件。
 *
 * 与 `cells.tsx` 对称：`Record<WidgetKind, …>` 保证 `WidgetKind` 新增取值时**编译期报缺键**。
 * 控件文件按「族」合并（文本族 / 数字族 / 选择族 / 日期族 / 复杂族），
 * 族内用 `field.widget` 分流 —— 少十几个文件，且同族改动集中在一处。
 *
 * 宿主换实现走 `SchemaFormProps.widgets` 覆盖单个键。
 */

import type { WidgetKind } from '@dasep-ai/common'
import type { WidgetComponent } from '../types.ts'
import { getDefaultLogger } from '@dasep-ai/common'

const log = getDefaultLogger("dasep-ui.schema-widgets")
import TextWidget from './TextWidget.tsx'
import NumberWidget from './NumberWidget.tsx'
import ChoiceWidget from './ChoiceWidget.tsx'
import DateWidget from './DateWidget.tsx'
import ComplexWidget from './ComplexWidget.tsx'

export const WIDGETS: Readonly<Record<WidgetKind, WidgetComponent>> = {
    text: TextWidget,
    textarea: TextWidget,
    password: TextWidget,

    number: NumberWidget,
    slider: NumberWidget,
    rate: NumberWidget,

    switch: ChoiceWidget,
    checkbox: ChoiceWidget,
    radio: ChoiceWidget,
    select: ChoiceWidget,
    multiselect: ChoiceWidget,
    'tree-select': ChoiceWidget,

    date: DateWidget,
    datetime: DateWidget,
    time: DateWidget,
    daterange: DateWidget,

    tags: ComplexWidget,
    table: ComplexWidget,
    subform: ComplexWidget,
    json: ComplexWidget,
    file: ComplexWidget,
}

/** 取控件：宿主覆盖 > 内置 > JSON 兜底（未知控件至少能显示原始值）。 */
export function resolveWidgetComponent(
    kind: WidgetKind,
    overrides?: Partial<Record<string, WidgetComponent>>,
): WidgetComponent {
    const builtin = WIDGETS[kind]
    if (builtin === undefined && !(overrides && kind in overrides)) {
        log.warn("未知控件类型，回退通用编辑", { op: "resolve-widget", where: "schema-form/widgets/index.tsx#resolveWidgetComponent", fields: { kind } })
    }
    return overrides?.[kind] ?? builtin ?? ComplexWidget
}

export { TextWidget, NumberWidget, ChoiceWidget, DateWidget, ComplexWidget }
