/**
 * 全域数映 · 业务表单 mock 件 —— 汇总与「权限 + 布局 → ViewConfig」的合并。
 *
 * 用法（两行把 mock 件编译成可渲染的视图）：
 *
 *   const specs = deriveFromOpenApiDocument(fixture.openapi, { serverId: fixture.businessId })
 *   const view  = compose(specs[0], fixtureToViewConfig(fixture, specs[0].id))
 *
 * 本模块**不引 React、不取数**；真实取数是 P1 的宿主取数桥（`host/dasep-views.ts`）。
 */

import type { ActionConfig, FieldAccess, ViewConfig } from 'dasep-common/schema'
import type { RfFormFixture } from './types.ts'
import { VOUCHER_FIXTURE } from './voucher.ts'
import { BALANCE_FIXTURE } from './balance.ts'

export type { RfFormFixture, RfFormLayout, RfFormPermissions } from './types.ts'
export { VOUCHER_FIXTURE } from './voucher.ts'
export { BALANCE_FIXTURE } from './balance.ts'

/** 已备好 mock 件的业务（按 `data/reflect.ts` 的 `RfBusiness.id` 关联）。 */
export const REFLECT_FORMS: readonly RfFormFixture[] = [VOUCHER_FIXTURE, BALANCE_FIXTURE]

const BY_BUSINESS = new Map(REFLECT_FORMS.map((fixture) => [fixture.businessId, fixture]))

/** 按业务 id 取 mock 件；没备好的业务返回 `undefined`（页面据此决定是否出列表）。 */
export function reflectFormOf(businessId: string | undefined): RfFormFixture | undefined {
    return businessId === undefined ? undefined : BY_BUSINESS.get(businessId)
}

/**
 * 列表「通用默认」——所有动态生成的列表都自带，业务布局可显式覆盖。
 * 多选 + 「引用提问」是平台级能力，不写在具体业务里。
 */
const DEFAULT_BATCH_ACTIONS: readonly ActionConfig[] = [
    { id: 'quote', label: '引用提问', kind: 'call', icon: 'reply' },
]

/**
 * 权限元数据 + 展示布局 → `ViewConfig`。
 *
 * `resourceId` 由调用方传入（= `deriveFromOpenApiDocument` 产出的 `spec.id`）—— 本函数不自己编译，
 * 免得数据层沾上编译链。
 */
export function fixtureToViewConfig(fixture: RfFormFixture, resourceId: string): ViewConfig {
    const { permissions: perm, layout } = fixture

    // 字段级权限：只读 / 不可见（同一个字段两条都命中时取后者）
    const fieldAccess: Record<string, FieldAccess> = {}
    for (const name of perm.readOnlyFields ?? []) {
        fieldAccess[name] = { ...fieldAccess[name], readOnly: true }
    }
    for (const name of perm.hiddenFields ?? []) {
        fieldAccess[name] = { ...fieldAccess[name], visible: false }
    }

    const config: ViewConfig = {
        resourceId,
        capabilities: perm.ops,
        list: {
            columns: layout.columns,
            searchable: layout.searchable,
            filters: layout.filters,
            // 通用默认：所有列表都可多选、都有「引用提问」（业务可显式关闭 / 覆盖）
            selectable: layout.selectable ?? true,
            batchActions: layout.batchActions ?? DEFAULT_BATCH_ACTIONS,
            pageSize: layout.pageSize,
            pageSizeOptions: layout.pageSizeOptions,
            defaultSort: layout.defaultSort,
        },
    }

    if (Object.keys(fieldAccess).length > 0) config.fieldAccess = fieldAccess
    if (layout.groups && layout.groups.length > 0) {
        config.form = { groups: layout.groups, columns: layout.formColumns }
    }
    if (layout.sections && layout.sections.length > 0) {
        config.detail = { sections: layout.sections, mask: perm.maskedFields }
    }
    if (layout.texts) config.texts = layout.texts

    return config
}
