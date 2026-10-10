/**
 * 列表视图 —— **兼容入口**。
 *
 * 列表页的实际实现已拆成独立构件，落在 `dasep-desktop/src/components/data-view/`：
 * `ViewQuery`（查询）/ `ViewActions`·`ViewHeader`·`ViewBatchBar`（按钮）/ `ViewTable`（列表）/ `ViewPager`（翻页），
 * 由 `DataListView` 组装。本文件只做 props 透传，保证 `SchemaView` 与预览台等既有引用无需改动。
 *
 * 口径见 `docs/dasep/schema-form.zh.md` §10。
 */

import type { SchemaTableProps } from './types.ts'
import DataListView from '../components/data-view/DataListView.tsx'

export default function SchemaTable({ model, texts, ...rest }: SchemaTableProps) {
    return <DataListView model={model} texts={texts} {...rest} />
}
