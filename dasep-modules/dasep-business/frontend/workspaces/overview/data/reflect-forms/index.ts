/**
 * 全域数映 · 业务表单 mock 件 —— 汇总与「**本地布局 + 授权 → ViewConfig**」的合并。
 *
 * 用法（把 mock 件编译成可渲染的视图）：
 *
 *   const spec   = deriveFromOpenApiDocument(fixture.openapi, { serverId: fixture.businessId })[0]
 *   const access = businessAccess(viewId)                       // data/reflect.ts
 *   const view   = compose(spec, fixtureToViewConfig(fixture, spec.id, access))
 *
 * ⚠️ **权限不写在 fixture 里**（2026-10-15 改）：操作闸门与字段策略一律由**授权**求值得到
 * （目录 `data/permission-catalog.ts#VIEWS` + 授权 `#ASSETS` → `dasep-common` 的 `viewAccess()`）。
 * 本模块只负责「**本地展示意图 + 授权结果** → `ViewConfig`」这一步合并 —— 而本地意图那份
 * （`layout`）的类型**就是 `ViewConfig` 本身**（见 `types.ts#RfFormLayout`），不是平行结构。
 *
 * 本模块**不引 React、不取数**；真实取数是 P1 的宿主取数桥（`host/dasep-views.ts`）。
 */

import type { ActionConfig, FieldAccess, MaskKind, ViewConfig, FieldPolicy, ViewAccess } from '@dasep-ai/common'
import type { RfFormFixture } from './types.ts'
// ⚠️ 2026-11-16：全域数映改走真实目录（后端 reflectCatalog），示例表单件**已下线**。
//    三份 fixture（voucher / balance / asset-card）保留在仓库里备查，但**不再注册、不再打包进树**。
//    要恢复示例数据，把下面三行 import 与 REFLECT_FORMS 的取值还原即可。
// import { VOUCHER_FIXTURE } from './voucher.ts'
// import { BALANCE_FIXTURE } from './balance.ts'
// import { ASSET_CARD_FIXTURE } from './asset-card.ts'

export type { RfFormFixture, RfFormLayout } from './types.ts'
// export { VOUCHER_FIXTURE } from './voucher.ts'
// export { BALANCE_FIXTURE } from './balance.ts'
// export { ASSET_CARD_FIXTURE } from './asset-card.ts'

/** 已备好 mock 件的业务 —— **已清空**：真实表单的契约来自后端「已提交契约」。 */
export const REFLECT_FORMS: readonly RfFormFixture[] = []

const BY_BUSINESS = new Map(REFLECT_FORMS.map((fixture) => [fixture.businessId, fixture]))

/**
 * 按**业务 id** 取 mock 件；没备好的业务返回 `undefined`（页面据此决定是否出列表）。
 *
 * ⚠️ 参数是业务 id（如 `'yonyou-gl-1'`），**不是 `viewId`** —— 树叶子拿的是 `viewId`，
 * 由 `data/reflect.ts#reflectFormOf()` 做这一层归一（那里才有 `viewId → businessId` 的表）。
 */
export function fixtureOfBusiness(businessId: string | undefined): RfFormFixture | undefined {
    return businessId === undefined ? undefined : BY_BUSINESS.get(businessId)
}

/**
 * 列表「通用默认」——所有动态生成的列表都自带，业务布局可显式覆盖。
 * 多选 + 「引用提问」是平台级能力，不写在具体业务里，也**不受表单能力闸门约束**。
 * 「引用提问」→ 新建会话窗口（`store/quoteAsk.ts`；「引用回复」已移除）。
 */
const DEFAULT_BATCH_ACTIONS: readonly ActionConfig[] = [
    { id: 'quote', label: '引用提问', kind: 'call', icon: 'reply' },
]

/** 授权侧的字段策略 → `ViewConfig.fieldAccess`（只读 / 不可见）。 */
function toFieldAccess(policy: FieldPolicy | undefined): Record<string, FieldAccess> {
    const access: Record<string, FieldAccess> = {}
    for (const name of policy?.readonly ?? []) access[name] = { ...access[name], readOnly: true }
    for (const name of policy?.hidden ?? []) access[name] = { ...access[name], visible: false }
    return access
}

/** 授权侧的脱敏口径 → `ViewConfig.detail.mask`。 */
function toMask(policy: FieldPolicy | undefined): Readonly<Record<string, MaskKind>> | undefined {
    const masked = policy?.masked
    return masked === undefined || Object.keys(masked).length === 0 ? undefined : masked
}

/**
 * **本地展示意图 + 授权求值结果** → `ViewConfig`（`compose()` 的唯一输入）。
 *
 * `resourceId` 由调用方传入（= `deriveFromOpenApiDocument` 产出的 `spec.id`）—— 本函数不自己编译，
 * 免得数据层沾上编译链。
 *
 * 两处「谁说了算」：**能力闸门**取 `access.capabilityFlags`（授权结果，`false` 即按钮不出现）；
 * **字段可见性 / 只读 / 脱敏**取 `access.fieldPolicy`。
 * 其余（列 / 筛选 / 分组 / 文案 / 批量动作默认）全是**本地意图**，云端不下发。
 */
export function fixtureToViewConfig(fixture: RfFormFixture, resourceId: string, access: ViewAccess): ViewConfig {
    const { layout } = fixture

    // 布局打底（`layout` 就是 ViewConfig 去掉求值产物后的形状）……
    const config: ViewConfig = {
        ...layout,
        resourceId,
        // ……授权覆盖：缺省能力为 false（目录没声明 / 没授权都不给按钮）
        capabilities: access.capabilityFlags,
    }

    // 列表的「平台级默认」（多选 + 引用提问）只在业务没显式给时补，属本地意图
    if (layout.list !== undefined) {
        config.list = {
            ...layout.list,
            selectable: layout.list.selectable ?? true,
            batchActions: layout.list.batchActions ?? DEFAULT_BATCH_ACTIONS,
        }
    }

    const fieldAccess = toFieldAccess(access.fieldPolicy)
    if (Object.keys(fieldAccess).length > 0) config.fieldAccess = fieldAccess

    const mask = toMask(access.fieldPolicy)
    if (mask !== undefined) config.detail = { ...layout.detail, mask }

    return config
}
