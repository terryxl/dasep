/**
 * P0 止血回归（2026-11-19 用户实报）：
 *
 * 现场：模型对「公司A」调 `dasep_table_delete`，回 `row_not_found：按 id 2123379708786774016 找不到该行`，
 * 模型据此编出「记录可能已被删除」。两件事同时成立：
 *   1. 契约里 **没有 delete 接口**（company/delete 被 derive 丢掉）⇒ 该报「没有删除能力」而不是行级报错；
 *   2. 即便有接口，本地业务表的行是 `synthesizeRows()` 的假数据（`MOCK-0001`…），
 *      写它 = 改假数据，真实系统里什么都没发生 ⇒ 真实契约系统（`source='openapi'`）一律不承接写。
 *
 * 演示表（`source='mcp'`）必须保持可写 —— 本地 demo 的「改完再查看得见」依赖它。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { TableQueryError, deleteRow, queryTable, updateRow } from '../src/table-query.ts'
import { setBusinessCatalogState } from '../src/data/business-catalog.ts'

/** 造一份最小契约：只有 id 一个字段，ops 由调用方给。 */
function specWith(id: string, title: string, ops: readonly ('list' | 'update' | 'delete')[]) {
    const out: Record<string, { target: { kind: 'http'; method: string; path: string } }> = {}
    const paths: Record<string, [string, string]> = {
        list: ['GET', '/api/archive/company/getlist'],
        update: ['POST', '/api/archive/company/update'],
        delete: ['POST', '/api/archive/company/delete/{deleteId}'],
    }
    for (const op of ops) {
        const [method, path] = paths[op]!
        out[op] = { target: { kind: 'http', method, path } }
    }
    return {
        id,
        title,
        primaryKey: 'id',
        fields: [{ name: 'id', label: 'id', type: 'string' as const }],
        ops: out,
        source: { kind: 'openapi' as const, ref: 'test' },
    }
}

/** 安装一份只含被测表单的目录（真源形状与 reflect-catalog 一致）。 */
function install(
    viewId: string,
    spec: ReturnType<typeof specWith>,
    backedByRealSystem: boolean,
): string {
    const table = `${viewId}_list`
    setBusinessCatalogState({
        revision: 'rev-test',
        backedByRealSystem,
        connectors: [{ connectorId: 'sys-test', systemCode: 'test', systemName: '测试系统', instanceName: '测试系统', modules: [], displayPath: '测试系统' }],
        views: [
            {
                viewId,
                connectorId: 'sys-test',
                title: spec.title,
                source: backedByRealSystem ? 'openapi' : 'mcp',
                capabilities: Object.keys(spec.ops) as ('list' | 'update' | 'delete')[],
                bindings: (Object.keys(spec.ops) as ('list' | 'update' | 'delete')[]).map((capability) => ({
                    capability,
                    toolId: `${viewId}_${capability}`,
                    target: 'tool' as const,
                })),
            },
        ],
        assets: [
            {
                assetId: `${viewId}_list`,
                kind: 'operation',
                name: `${spec.title} · 查询`,
                effect: 'allow',
                mandatory: true,
                subject: { kind: 'merchant', id: 'merchant-test' },
                origin: 'official',
                installState: 'granted',
            },
            {
                assetId: `${viewId}_update`,
                kind: 'operation',
                name: `${spec.title} · 编辑`,
                effect: 'allow',
                mandatory: true,
                subject: { kind: 'merchant', id: 'merchant-test' },
                origin: 'official',
                installState: 'granted',
            },
            {
                assetId: `${viewId}_delete`,
                kind: 'operation',
                name: `${spec.title} · 删除`,
                effect: 'allow',
                mandatory: true,
                subject: { kind: 'merchant', id: 'merchant-test' },
                origin: 'official',
                installState: 'granted',
            },
        ],
        operations: [],
        specs: [{ ...spec, id: viewId }],
    })
    // 表的写法 = list 绑定去掉能力后缀（`demo_company_list` → `demo_company`）
    return viewId
}

test('契约里没有 delete 接口 → no_capability（不再报 row_not_found 让模型编"可能已被删除"）', () => {
    const table = install('api_archive_company', specWith('api_archive_company', '公司A', ['list', 'update']), true)
    assert.throws(
        () => deleteRow(table, '2123379708786774016'),
        (e: unknown) =>
            e instanceof TableQueryError &&
            e.code === 'no_capability' &&
            /该表单没有「删除」能力：契约里没有 delete 接口/.test(e.message),
    )
})

test('真实契约系统（source=openapi）即便有 delete 接口，也不承接本地写（write_not_wired，且零副作用）', () => {
    const table = install('api_archive_company', specWith('api_archive_company', '公司A', ['list', 'update', 'delete']), true)
    assert.throws(
        () => deleteRow(table, '2123379708786774016'),
        (e: unknown) =>
            e instanceof TableQueryError &&
            e.code === 'write_not_wired' &&
            /POST \/api\/archive\/company\/delete\/\{deleteId\}/.test(e.message) &&
            /没有发出任何请求/.test(e.message),
    )
    // 修改同理：不落到假表
    assert.throws(
        () => updateRow(table, '2123379708786774016', { id: 'x' }),
        (e: unknown) => e instanceof TableQueryError && e.code === 'write_not_wired',
    )
})

test('读：真实系统表 → read_not_wired（不返回合成行，模型没法在假行上回答"查公司A"）', () => {
    const table = install('api_archive_company', specWith('api_archive_company', '公司A', ['list', 'update', 'delete']), true)
    assert.throws(
        () => queryTable(table, { limit: 5 }),
        (e: unknown) =>
            e instanceof TableQueryError &&
            e.code === 'read_not_wired' &&
            /GET \/api\/archive\/company\/getlist/.test(e.message) &&
            /没有返回任何数据/.test(e.message),
    )
})

test('读：演示表（source=mcp）照常返回合成行，本地 demo 不受影响', () => {
    const table = install('demo_company', specWith('demo_company', '演示公司', ['list', 'update', 'delete']), false)
    const r = queryTable(table, { limit: 5 })
    assert.equal(r.rows.length, 5)
    assert.equal(r.title, '演示公司')
})

test('演示表（source=mcp）仍可写：本地 demo 的"改完再查"不能被这两道校验误伤', () => {
    const table = install('demo_company', specWith('demo_company', '演示公司', ['list', 'update', 'delete']), false)
    const r = deleteRow(table, 'MOCK-0001')
    assert.equal(r.id, 'MOCK-0001')
    assert.equal(r.title, '演示公司')
})

