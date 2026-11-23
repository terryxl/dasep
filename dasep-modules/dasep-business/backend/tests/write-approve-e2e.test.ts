/**
 * 端到端回归（2026-11-20 用户实报「删除还是不好使」）：
 *
 * 现场矛盾：离线判定 = approve，但线上对话的 `dasep_table_delete` 回了 `[row_not_found]`、
 * 审批库里一条对话来源的单据都没有。查证结论：那两次失败分别发生在 **11-19 19:36** 与
 * **11-20 10:10**（进程重启前的旧产物），重启后模型只是照着旧结果断言「删不掉」，没有再调用。
 *
 * 本测试把「真实系统契约表 + 真实审批库 + 真实模块注册表 + 真实工具入口」四条一起摆上，
 * 守住这条链：
 *   工具 `dasep_table_delete` → 模块审核 dispatch → **approve** → 建单 → 工具按成功返回
 *   `{pending:true, ticketCode}`（不是抛错）。
 *
 * 关键：绝不允许再退回到「本地 deleteRow → row_not_found」。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BUSINESS_TABLE_DELETE_TOOL } from '@dasep-ai/common'
import { createAppDbAt, ensureApprovalTaskSchema, createApprovalTaskStore } from '@dasep-ai/storage'
import {
    createApprovalToolRegistry,
    createModuleApprovalRegistry,
    setApprovalCenter,
    setModuleApprovalRegistry,
    type ApprovalCenter,
    type ApprovalToolRegistration,
} from '@dasep-ai/core'
import { businessDispatchHandler } from '../src/approval/dispatch.ts'
import { executeLocal } from '../src/approval-runner.ts'
import { buildBusinessWriteRegistrations } from '../src/approval/register.ts'
import { ACTIONS } from '../src/tools/business-table-tools.ts'
import { setBusinessCatalogState, buildOperationsOf } from '../src/data/business-catalog.ts'
import { APPROVAL_POLICY } from './fixtures/approval-policy.fixture.ts'

const VIEW_ID = 'openapi_oas-sys-mwin3zks-27t_api_archive_company_getlist'
const TABLE = VIEW_ID
const REAL_ID = '2123379708786774016'

function cleanup(dir: string): void {
    const nap = new Int32Array(new SharedArrayBuffer(4))
    for (let i = 0; i < 8; i += 1) {
        try {
            rmSync(dir, { recursive: true, force: true })
            return
        } catch {
            Atomics.wait(nap, 0, 0, 60)
        }
    }
}

/** 装一份「真实系统契约表」目录：list/update/delete 三能力都挂在真实系统上。 */
function installRealSystemCatalog(): void {
    const ops = {
        list: { target: { kind: 'http' as const, method: 'GET', path: '/api/archive/company/getlist' } },
        update: { target: { kind: 'http' as const, method: 'POST', path: '/api/archive/company/update' } },
        delete: { target: { kind: 'http' as const, method: 'POST', path: '/api/archive/company/delete/{deleteId}' } },
    }
    const views = [{
        viewId: VIEW_ID,
        connectorId: 'sys-mwin3zks-27t',
        title: '公司A',
        source: 'openapi',
        capabilities: ['list', 'update', 'delete'] as ('list' | 'update' | 'delete')[],
        bindings: (['list', 'update', 'delete'] as const).map((capability) => ({
            capability,
            toolId: `${VIEW_ID}_${capability}`,
            target: 'tool' as const,
        })),
    }]
    setBusinessCatalogState({
        revision: 'rev-e2e',
        backedByRealSystem: true,
        policy: APPROVAL_POLICY,
        connectors: [{
            connectorId: 'sys-mwin3zks-27t',
            systemCode: 'mwin3zks-27t',
            systemName: '永逊MES',
            instanceName: '永逊MES',
            modules: [],
            displayPath: '永逊MES',
        }],
        views,
        assets: (['list', 'update', 'delete'] as const).map((capability) => ({
            assetId: `${VIEW_ID}_${capability}`,
            kind: 'operation' as const,
            name: `公司A · ${capability}`,
            effect: 'allow' as const,
            mandatory: true,
            subject: { kind: 'merchant' as const, id: 'merchant-test' },
            origin: 'official' as const,
            installState: 'granted' as const,
        })),
        // ★ 必须由 views 生成（生产 `index.ts` 也是 `buildOperationsOf(views)`）：
        //   operations 为空 ⇒ 中枢目录查不到这条动作的 verb/risk ⇒ 策略拿不到
        //   「写操作需审核」的判据，会让删除被当成 pass 直接放行。
        operations: buildOperationsOf(views),
        specs: [{
            id: VIEW_ID,
            title: '公司A',
            primaryKey: 'id',
            fields: [{ name: 'id', label: 'id', type: 'string' as const }],
            ops,
            source: { kind: 'openapi' as const, ref: 'test' },
        }],
    })
}

test('真实系统表的删除：走审核建单，工具返回 pending（绝不落到本地 row_not_found）', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-e2e-delete-'))
    t.after(() => cleanup(dir))
    const db = createAppDbAt(join(dir, 'dasep.db'))
    await db.open()
    await ensureApprovalTaskSchema(db)
    const store = createApprovalTaskStore(db)

    const registry = createApprovalToolRegistry()
    for (const reg of buildBusinessWriteRegistrations()) registry.register(reg as ApprovalToolRegistration)
    setApprovalCenter({ store, registry } as unknown as ApprovalCenter)

    const mod = createModuleApprovalRegistry()
    setModuleApprovalRegistry(mod)
    mod.register({
        moduleId: 'dasep.business',
        approvalChannel: 'business-approval',
        toolIds: [BUSINESS_TABLE_DELETE_TOOL],
        dispatch: businessDispatchHandler,
        executeLocal,
    } as never)

    installRealSystemCatalog()

    const action = ACTIONS.find((a) => a.name === BUSINESS_TABLE_DELETE_TOOL)
    assert.ok(action?.execute !== undefined, '删除工具必须存在')

    const result = await action!.execute!(
        { table: TABLE, id: REAL_ID, reason: '用户明确要求删除该条公司A记录' },
        { agent: { id: 'session-e2e' } },
    )
    const out = result as Record<string, unknown>
    assert.equal(out.pending, true, '结果必须是 pending:true（不是抛错、不是 row_not_found）')
    assert.match(String(out.ticketCode), /^AP-/, '必须给出审批单号')
    assert.match(String(out.message), /已提交人工审核/, '文案要说清"已提交人工审核"')

    const tasks = await store.listPending()
    assert.equal(tasks.length, 1, '必须真的建了一张单（对话来源，不是 mcp）')
    const task = tasks[0] as unknown as { sessionId?: string; toolName?: string; argsJson?: string }
    assert.equal(task.sessionId, 'session-e2e', '单据必须属于本次对话会话')
    // 单据上的工具名是**能力坐标**（`<表>_delete`），不是平台工具名 dasep_table_delete：
    // dispatch 用 subject.toolId 建单（审批清单按"哪个系统的哪个动作"展示）。真机库里
    // 那三条 mcp 单据同样是 `openapi_…_company_delete_delete`，此处同口径。
    assert.equal(task.toolName, `${VIEW_ID}_delete`, '单据工具名 = 该表的 delete 能力坐标')
    // 单据里必须带**完整 19 位 id**（JSON.parse 精度丢失会让批准后的执行打错行；
    // 这里读整条实体序列化后的文本，不依赖 store 的字段命名风格）。
    const entity = await store.get((task as unknown as { taskId: string }).taskId)
    assert.match(JSON.stringify(entity), new RegExp(REAL_ID), '单据里要带完整 id（19 位不丢精度）')

    await db.close()
})
