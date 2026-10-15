/**
 * 全域数映「授权业务树」契约自检。
 *
 * 验的是**派生规则**（`docs/dasep/unified-permission-rbac.zh.md` §6.9）而不是页面：
 *
 *  目录（`permission-catalog.ts#VIEWS`）× 授权（`#ASSETS`） ─buildReflectTree→ 树
 *
 * 四条硬规矩：
 *  ① 表单要**含 `list`** 才进树（期末结账没有列表页 ⇒ 不进）；
 *  ② **空模块不展示**（用友「报表」两条都没授权 ⇒ 整模块消失）；
 *  ③ **`deny` 一票否决**（企业微信连接器级 deny ⇒ 整系统消失；飞书多维表格 deny ⇒ 该叶子消失）；
 *  ④ 树的 `capabilities` 与右侧 `viewAccess()` **同一 revision / 同一次求值**。
 *
 * ⚠️ mock 数据在 `dasep-desktop/data/`；本测试**只读**、不改任何东西。
 */

import { strict as assert } from 'node:assert'
import { test } from 'node:test'

// ★ 派生逻辑（纯函数）在 dasep-common —— 云端也可直接下发同一形状的树（§6.9.3 两条路）
import { buildReflectTree, countTree, evalAssets, viewAccess } from '../dasep-common/src/permission-approval/asset-eval.ts'
import {
    ASSETS,
    ASSETS_REVISION,
    CAPABILITY_LABELS,
    CONNECTORS,
    OPERATIONS,
    SPECS,
    VIEWS,
} from '../dasep-desktop/data/permission-catalog.ts'
import {
    REFLECT_COUNTS,
    REFLECT_SYSTEMS,
    REFLECT_TREE,
    businessAccess,
    reflectTitle,
    specOfViewId,
} from '../dasep-desktop/data/reflect.ts'

const TREE = buildReflectTree({
    connectors: CONNECTORS,
    views: VIEWS,
    assets: ASSETS,
    revision: ASSETS_REVISION,
})

/** 树里的全部 viewId（摊平三级）。 */
const TREE_VIEW_IDS = new Set(
    TREE.systems.flatMap((sys) =>
        sys.modules.length === 0
            ? (sys.views ?? []).map((leaf) => leaf.viewId)
            : sys.modules.flatMap((mod) => mod.views.map((leaf) => leaf.viewId)),
    ),
)

function viewIdOf(businessId: string): string {
    const found = VIEWS.find((view) => view.viewId.includes(businessId))
    assert.ok(found !== undefined, `目录里找不到业务 ${businessId} 的表单`)
    return found.viewId
}

test('① 目录自洽：连接器 / 模块 / 表单 / 操作四张表引用完整', () => {
    const connectorIds = new Set(CONNECTORS.map((c) => c.connectorId))
    const opToolIds = new Set(OPERATIONS.map((op) => op.toolId))

    for (const view of VIEWS) {
        assert.ok(connectorIds.has(view.connectorId), `表单 ${view.viewId} 的连接器不存在`)
        // 绑定指向的工具必须在操作目录里
        for (const binding of view.bindings) {
            assert.ok(opToolIds.has(binding.toolId), `表单 ${view.viewId} 绑定了目录外的工具 ${binding.toolId}`)
        }
        // 能力与绑定一一对应（否则「有按钮没工具」）
        assert.deepEqual(
            view.bindings.map((b) => b.capability).sort(),
            [...view.capabilities].sort(),
            `表单 ${view.viewId} 的 capabilities 与 bindings 不一致`,
        )
    }

    // 模块名称的唯一真源在 ConnectorDescriptor（操作侧只放 moduleId）
    const moduleIds = new Set(CONNECTORS.flatMap((c) => c.modules.map((m) => m.moduleId)))
    for (const op of OPERATIONS) {
        if (op.moduleId !== undefined) assert.ok(moduleIds.has(op.moduleId), `操作 ${op.toolId} 的 moduleId 不在目录里`)
    }
    // ★ 一能力一工具（工具名不得重复）
    assert.equal(opToolIds.size, OPERATIONS.length, '操作目录里出现了重复 toolId')
})

test('① 规则：不含 list 的表单不进树（期末结账）', () => {
    const closeId = viewIdOf('yonyou-gl-3')
    const closeView = VIEWS.find((v) => v.viewId === closeId)
    assert.ok(closeView !== undefined)
    assert.ok(!closeView.capabilities.includes('list'), '期末结账不该有 list 能力')
    assert.ok(!TREE_VIEW_IDS.has(closeId), '没有列表页的表单不该出现在树里')
})

test('② 规则：空模块不展示（用友「报表」两条都没授权）', () => {
    const yonyou = TREE.systems.find((sys) => sys.connectorId === 'yonyou-prod')
    assert.ok(yonyou !== undefined, '用友系统本身应有可见表单')
    assert.deepEqual(
        yonyou.modules.map((m) => m.moduleId),
        ['yonyou-gl', 'yonyou-fa'],
        '报表模块下无可见表单 ⇒ 整模块消失',
    )
    // 模块未授权 ≠ 系统消失：总账 / 固定资产照常
    assert.ok(TREE_VIEW_IDS.has(viewIdOf('yonyou-gl-1')))
    assert.ok(TREE_VIEW_IDS.has(viewIdOf('yonyou-fa-1')))
    assert.ok(!TREE_VIEW_IDS.has(viewIdOf('yonyou-rpt-1')), '未授权的报表不该出现')
})

test('③ 规则：deny 一票否决（连接器级 / 操作级）', () => {
    // 连接器级 deny ⇒ 整系统不进树
    assert.ok(
        !TREE.systems.some((sys) => sys.connectorId === 'wecom-prod'),
        '企业微信被 deny，不该出现在树里（「不展示被拒的」）',
    )
    assert.ok(!TREE_VIEW_IDS.has(viewIdOf('wecom-1')))
    // 操作级 deny ⇒ 只否掉那一个叶子
    const feishu = TREE.systems.find((sys) => sys.connectorId === 'feishu-prod')
    assert.ok(feishu !== undefined)
    const feishuLeafIds = (feishu.views ?? []).map((leaf) => leaf.viewId)
    assert.equal(feishuLeafIds.length, 3, '飞书 4 条里应只剩 3 条（多维表格被 deny）')
    assert.ok(!feishuLeafIds.includes(viewIdOf('feishu-4')))
})

test('④ 无模块层的系统：叶子直挂 `views`（`modules` 为空数组）', () => {
    const feishu = TREE.systems.find((sys) => sys.connectorId === 'feishu-prod')
    assert.ok(feishu !== undefined)
    assert.equal(feishu.modules.length, 0)
    assert.ok((feishu.views ?? []).length > 0, '无模块系统必须把叶子挂在 views 上，否则整片丢掉')
    // 有模块层的系统不该同时有 views
    for (const sys of TREE.systems) {
        if (sys.modules.length > 0) assert.equal(sys.views, undefined, `${sys.connectorId} 同时有 modules 与 views`)
    }
})

test('④ 树与右侧同一 revision、同一次求值', () => {
    assert.equal(TREE.revision, ASSETS_REVISION)
    const evaled = evalAssets(ASSETS)
    for (const viewId of TREE_VIEW_IDS) {
        const fromTree = findLeafCapabilities(viewId)
        const right = viewAccess(viewId, VIEWS, evaled)
        assert.deepEqual(
            [...fromTree],
            [...right.capabilities],
            `${viewId} 左树能力与右侧求值不一致（会出现「树里有导出按钮、点进去没有」）`,
        )
        assert.ok(right.capabilities.includes('list'), `${viewId} 进树就必须含 list`)
    }
})

function findLeafCapabilities(viewId: string): readonly string[] {
    for (const sys of TREE.systems) {
        const leaves = sys.modules.length === 0 ? (sys.views ?? []) : sys.modules.flatMap((m) => m.views)
        const hit = leaves.find((leaf) => leaf.viewId === viewId)
        if (hit !== undefined) return hit.capabilities
    }
    assert.fail(`树里找不到 ${viewId}`)
}

test('权限也上了：按钮闸门 + 字段策略 + 数据范围', () => {
    const voucherId = viewIdOf('yonyou-gl-1')
    const voucher = businessAccess(voucherId)
    // 凭证管理：目录 6 个能力全授 ⇒ 6 个按钮都在
    assert.deepEqual(voucher.capabilities, ['list', 'get', 'create', 'update', 'delete', 'export'])
    assert.equal(voucher.capabilityFlags.list, true)
    assert.equal(voucher.capabilityFlags.import, false)
    // 字段级：期间只读、备注脱敏
    assert.deepEqual(voucher.fieldPolicy?.readonly, ['period'])
    assert.deepEqual(voucher.fieldPolicy?.masked, { remark: 'secret' })
    // 数据范围：本部门及下级
    assert.deepEqual(voucher.dataScope, { kind: 'dept', includeSubtree: true })

    // 科目余额表：只读报表 —— 没有增删改；`org` 字段不可见
    const balance = businessAccess(viewIdOf('yonyou-gl-2'))
    assert.deepEqual(balance.capabilities, ['list', 'get', 'export'])
    assert.equal(balance.capabilityFlags.create, false)
    assert.deepEqual(balance.fieldPolicy?.hidden, ['org'])
})

test('左树口径：能力文案齐备、标题可解析、规模只数可见的', () => {
    for (const kind of Object.keys(CAPABILITY_LABELS)) {
        assert.ok(typeof CAPABILITY_LABELS[kind as keyof typeof CAPABILITY_LABELS] === 'string')
    }
    // 左树里每个叶子都能被 reflectTitle 解析出名字（否则右侧标题会兜底成「全域数映」）
    for (const viewId of TREE_VIEW_IDS) {
        assert.notEqual(reflectTitle(viewId), '全域数映', `${viewId} 解析不出标题`)
    }
    const counts = countTree(TREE)
    assert.equal(REFLECT_COUNTS.systems, counts.systems)
    assert.equal(REFLECT_COUNTS.businesses, counts.views)
    assert.equal(REFLECT_SYSTEMS.length, counts.systems)
    // 只数可见的：企业微信不在、飞书 3 条
    assert.ok(counts.systems < CONNECTORS.length, '有被拒的系统 ⇒ 可见系统数应少于目录数')
})

test('页面数据源 = DTO 本身（零投影）：左树原样转发、契约从目录取', () => {
    // ① 左树就是 ReflectTreeDto.systems 的同一份引用 —— 没有任何 RfSystem / RfBusiness 中间层
    assert.equal(REFLECT_SYSTEMS, REFLECT_TREE.systems, '左树必须是 REFLECT_TREE.systems 原样，不得投影出第二份')

    for (const sys of REFLECT_SYSTEMS) {
        // ★ DTO 原名（不是投影后的 id / name）
        assert.equal(typeof sys.connectorId, 'string')
        assert.equal(typeof sys.instanceName, 'string')
        assert.equal(typeof sys.systemCode, 'string')
        assert.ok(!('name' in sys), '系统节点不该有投影字段 name（DTO 里叫 instanceName）')
        assert.ok(!('id' in sys), '系统节点不该有投影字段 id（DTO 里叫 connectorId）')
        assert.ok(!('icon' in sys), '图标是本地展示映射，不该混进数据')

        for (const mod of sys.modules) {
            assert.equal(typeof mod.moduleId, 'string')
            assert.equal(typeof mod.name, 'string')
            for (const leaf of mod.views) {
                assert.equal(typeof leaf.viewId, 'string')
                assert.equal(leaf.kind, 'form')
                assert.ok(!('businessId' in leaf), '叶子不该有投影字段 businessId（DTO 里叫 viewId）')
            }
        }
    }

    // ② 右侧契约来自目录的 SPECS —— 页面不碰 openapi、不自己调编译器
    const voucherId = viewIdOf('yonyou-gl-1')
    const spec = specOfViewId(voucherId)
    assert.ok(spec !== undefined, '凭证管理的 ResourceSpec 应在目录里')
    assert.equal(spec.id, voucherId, 'ResourceSpec.id 必须等于 viewId（目录与契约之间的桥）')
    assert.ok(SPECS.some((row) => row.id === voucherId))
    // ③ 当前只有两张表单备了契约（其余待补）
    assert.equal(SPECS.length, 2)
})
