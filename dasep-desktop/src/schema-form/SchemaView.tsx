/**
 * 视图分发器 —— 按 `model.kind` 转发到列表 / 详情 / 表单。
 *
 * 宿主只要拿一份 `PageModel` 就能出整页；三种形态的 props 差异在这里被收平。
 * 加新形态（如「看板」）时只改本文件 + `PageModel` 联合类型。
 */

import type { SchemaViewProps } from './types.ts'
import SchemaTable from './SchemaTable.tsx'
import SchemaDetail from './SchemaDetail.tsx'
import SchemaForm from './SchemaForm.tsx'

export default function SchemaView({
    model,
    onIntent,
    onSearchChange,
    onFilterChange,
    onSelectionChange,
    onFieldChange,
    cellRenderers,
    widgets,
    texts,
    className,
}: SchemaViewProps) {
    if (model.kind === 'list') {
        return (
            <SchemaTable
                model={model}
                onIntent={onIntent}
                onSearchChange={onSearchChange}
                onFilterChange={onFilterChange}
                onSelectionChange={onSelectionChange}
                cellRenderers={cellRenderers}
                texts={texts}
                className={className}
            />
        )
    }

    if (model.kind === 'detail') {
        return <SchemaDetail model={model} onIntent={onIntent} texts={texts} className={className} />
    }

    return (
        <SchemaForm
            model={model}
            onIntent={onIntent}
            onFieldChange={onFieldChange}
            widgets={widgets}
            texts={texts}
            className={className}
        />
    )
}
