/**
 * 声明式视图渲染层 —— barrel。
 *
 * | | 内容 |
 * |---|---|
 * | 视图组件 | `SchemaView`（分发）/ `SchemaTable` / `SchemaDetail` / `SchemaForm` |
 * | 契约 | `types.ts`（props / `IntentHandler` / `ViewActionContext` / `CellProps` / `WidgetProps`） |
 * | 纯函数 | `intent.ts`（意图补齐）/ `display.ts`（值格式化）/ `texts.ts`（文案兜底）/ `widgets/readonly.ts` |
 * | 注册表 | `cells.tsx`（列渲染器）/ `widgets/index.tsx`（表单控件） |
 *
 * 渲染层**不引 `dasep-common` 根 barrel**（那会连带拽进 `node:*` 依赖），
 * 只走 `dasep-common/schema` 子路径 —— 该子路径按设计零依赖、零 IO、零 DOM。
 */

export { default as SchemaView } from './SchemaView.tsx'
export { default as SchemaTable } from './SchemaTable.tsx'
export { default as SchemaDetail } from './SchemaDetail.tsx'
export { default as SchemaForm } from './SchemaForm.tsx'
export { default as FieldShell } from './FieldShell.tsx'

export type {
    CellProps,
    CellRendererComponent,
    IntentHandler,
    SchemaDetailProps,
    SchemaFormProps,
    SchemaTableProps,
    SchemaViewProps,
    ViewActionContext,
    ViewTextsProps,
    WidgetComponent,
    WidgetProps,
} from './types.ts'

export {
    DEFAULT_ID_FIELD,
    isActionVisible,
    isSelected,
    recordId,
    resolveActionIntent,
    toggleSelection,
} from './intent.ts'

export {
    DEFAULT_TEXTS,
    mergeTexts,
} from './texts.ts'

export {
    EMPTY_TEXT,
    displayBoolean,
    displayEnum,
    displayJson,
    displayText,
    formatDate,
    formatNumber,
    formatValue,
    isEmptyValue,
} from './display.ts'
export type { ValueKind } from './display.ts'

export { CELL_RENDERERS, resolveCellRenderer } from './cells.tsx'

export {
    WIDGETS,
    resolveWidgetComponent,
    TextWidget,
    NumberWidget,
    ChoiceWidget,
    DateWidget,
    ComplexWidget,
} from './widgets/index.tsx'

export { widgetText } from './widgets/readonly.ts'
