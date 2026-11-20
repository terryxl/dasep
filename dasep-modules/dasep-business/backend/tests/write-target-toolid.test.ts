/**
 * 「工具名 → (表, 动词)」必须按目录 bindings 精确反查（2026-11-20 MCP 实报回归）。
 *
 * 事故链：
 * 1. 契约 `POST /api/archive/company/delete/{deleteId}` 部署出的工具名是
 *    `openapi_oas-…_api_archive_company_delete_delete`（族 id 自带 `_delete` + 能力后缀）；
 * 2. 写闸门早先按"去掉末尾 `_delete` 就是表名"推断 → 得到 `…_api_archive_company_delete`；
 * 3. 那不是任何表单的 list 别名 → `judgeTableWrite` 抛 `unknown_table`；
 * 4. MCP 出站把异常变 `-32603 内部错误`（用户侧表现就是「删不掉」）。
 *
 * 本测试锁两件事：
 * - binding 反查能把写工具名映射回**列表别名**（`getlist` 不剥后缀，所以别名就是完整 list 工具名）；
 * - 解析到的表不存在时，判定失败**返回 block**（不是抛异常/500）—— fail-closed 且能给人话原因。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolveWriteSubjectOfToolId } from '../src/table-query.ts'
import { businessCatalogState, setBusinessCatalogState } from '../src/data/business-catalog.ts'
import { businessDispatchHandler } from '../src/approval/dispatch.ts'

const LIST_TOOL = 'openapi_oas-sys-mwin3zks-27t_api_archive_company_getlist'
const DELETE_TOOL = 'openapi_oas-sys-mwin3zks-27t_api_archive_company_delete_delete'
const UPDATE_TOOL = 'openapi_oas-sys-mwin3zks-27t_api_archive_company_update_update'

const saved = businessCatalogState()

/** 真实契约形态的目录：一个表单 + 列表/删除两条绑定（与 reflect-catalog 新写法一致）。 */
setBusinessCatalogState({
    revision: saved.revision,
    connectors: [],
    views: [
        {
            viewId: 'openapi:sys-mwin3zks-27t/api-archive-company',
            connectorId: 'sys-mwin3zks-27t',
            title: '公司A',
            source: 'openapi',
            capabilities: ['list', 'delete'],
            bindings: [
                { capability: 'list', toolId: LIST_TOOL, target: 'tool' },
                { capability: 'delete', toolId: DELETE_TOOL, target: 'tool' },
            ],
        },
    ],
    assets: [],
    operations: [],
    specs: [],
} as never)

test('binding 反查：删除工具名 → (列表别名, delete)', () => {
    const subject = resolveWriteSubjectOfToolId(DELETE_TOOL)
    assert.deepEqual(subject, { table: LIST_TOOL, op: 'delete' })
})

test('binding 反查：不在目录里的工具名 → undefined（交给后续规则/非写路径）', () => {
    assert.equal(resolveWriteSubjectOfToolId(UPDATE_TOOL), undefined)
    assert.equal(resolveWriteSubjectOfToolId('openapi_oas-…_api_archive_company_delete_list'), undefined)
    assert.equal(resolveWriteSubjectOfToolId(''), undefined)
})

test('判定失败不冒 500：表解析不到 ⇒ block + 可读原因', async () => {
    // 目录里这条 delete 绑定存在，但 specs 为空 ⇒ judgeTableWrite 内部 locateView 找不到表
    const result = await businessDispatchHandler({
        toolId: DELETE_TOOL,
        args: { id: '9999999999999999999' },
        sessionId: 'test',
        callId: 'test-1',
    } as never)
    assert.equal(result.ok, false)
    assert.equal(result.verdict, 'block')
    assert.match(result.reason ?? '', /^\[unknown_table\]/)
    assert.match(result.reason ?? '', /重试不会通过/)
})

test('非写工具不解析成写目标（列表工具直接放行）', () => {
    assert.equal(resolveWriteSubjectOfToolId(LIST_TOOL), undefined)
})

// 末个测试跑完把目录还原，避免影响同进程里的其它测试文件（node --test 每文件独立进程，这里只做保险）
test('还原目录', () => {
    setBusinessCatalogState(saved)
    assert.equal(businessCatalogState().views.length, saved.views.length)
})
