/**
 * 「需人工审核」必须是**成功**工具结果，不是 Error（2026-11-20 实报回归）。
 *
 * 现场：模型对「公司A」调 `dasep_table_delete`，工具把 dispatch 的 approve 结论当异常抛出
 * （`执行失败！Error: 已提交人工审核（单号 AP-…）`），模型据此认定"删不掉"，连续两轮重试，
 * 最后干脆向用户断言「这条删除无法通过当前工具完成」。
 *
 * 口径：`allow` → 真执行；`approve-required` → 返回 `{pending:true, ticketCode, message}`；
 * `block`（含 unauthorized）仍是异常文案（这类是终态拒绝，不该被当成成功）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BUSINESS_TABLE_CREATE_TOOL, BUSINESS_TABLE_DELETE_TOOL, BUSINESS_TABLE_UPDATE_TOOL } from '@dasep-ai/common'
import { createModuleApprovalRegistry, setModuleApprovalRegistry } from '@dasep-ai/core'
import { ACTIONS } from '../src/tools/business-table-tools.ts'

function registerStubDispatch(verdict: 'approve-required' | 'block'): void {
    const reg = createModuleApprovalRegistry()
    setModuleApprovalRegistry(reg)
    reg.register({
        moduleId: 'dasep.business',
        toolIds: [BUSINESS_TABLE_DELETE_TOOL, BUSINESS_TABLE_UPDATE_TOOL],
        dispatch: async () => ({
            ok: true,
            verdict,
            taskId: verdict === 'approve-required' ? 'task-1' : undefined,
            ticketCode: verdict === 'approve-required' ? 'AP-20261120-0009' : undefined,
            reason: verdict === 'approve-required'
                ? '已提交人工审核（单号 AP-20261120-0009）。\n对「公司A」id=2123379708786774016 的删除受审批策略管控，本次**尚未执行**。'
                : '[unauthorized] 当前账号没有删除这张表的权限。',
        }) as never,
        executeLocal: async () => 'noop',
    } as never)
}

function actionOf(name: string) {
    const hit = ACTIONS.find((a) => a.name === name)
    assert.ok(hit !== undefined, `应存在工具 ${name}`)
    return hit!
}

/** execute 正确还不够：pending 必须能被 output.render 消费（现场就是 render 抛错）。 */
function assertPendingRender(toolName: string, result: unknown): void {
    const action = actionOf(toolName)
    assert.ok(action.output?.render !== undefined, `${toolName} 必须有 output.render`)
    const blocks = action.output!.render!({}, result) as { type: string; text: string }[]
    assert.equal(blocks.length, 1, 'pending 必须渲染成一条文本')
    assert.match(blocks[0]!.text, /已提交人工审核/, '文案必须明确是审核挂起')
    assert.match(blocks[0]!.text, /AP-/, '文案必须带单号')
    assert.match(blocks[0]!.text, /不需要再发一次指令/, '必须明确阻止重试')
}

test('approve-required 的删除：返回 pending 结构化结果，不抛错', async () => {
    registerStubDispatch('approve-required')
    const result = await actionOf(BUSINESS_TABLE_DELETE_TOOL).execute!(
        { table: 'openapi_oas-sys-mwin3zks-27t_api_archive_company_getlist', id: '2123379708786774016', reason: '用户明确要求删除' },
        undefined,
    )
    const out = result as Record<string, unknown>
    assert.equal(out.pending, true, 'pending 必须为 true（模型据此判断"已挂起等审批"）')
    assert.equal(out.ticketCode, 'AP-20261120-0009', '带单号')
    assert.match(String(out.message), /已提交人工审核/, 'message 带完整用户文案')
    assertPendingRender(BUSINESS_TABLE_DELETE_TOOL, out)
})

test('block（unauthorized）：仍是异常（终态拒绝，不得伪装成功）', async () => {
    registerStubDispatch('block')
    await assert.rejects(
        async () => actionOf(BUSINESS_TABLE_UPDATE_TOOL).execute!(
            { table: 'openapi_oas-sys-mwin3zks-27t_api_archive_company_getlist', id: '1', patch: { company_name: 'x' } },
            undefined,
        ),
        /\[unauthorized\]/,
    )
})

test('approve-required 的修改：pending 结果能被 output.render 消费（同类渲染 bug 回归）', async () => {
    registerStubDispatch('approve-required')
    const result = await actionOf(BUSINESS_TABLE_UPDATE_TOOL).execute!(
        { table: 'openapi_oas-sys-mwin3zks-27t_api_archive_company_getlist', id: '2123379708786774016', patch: { company_name: 'x' } },
        undefined,
    )
    assertPendingRender(BUSINESS_TABLE_UPDATE_TOOL, result)
})

test('新增（create）：同样返回 pending 结构化结果，且 values 以 body 进单', async () => {
    const reg = createModuleApprovalRegistry()
    setModuleApprovalRegistry(reg)
    let seenArgs: Record<string, unknown> | undefined
    const dispatch = async (input: unknown) => {
        seenArgs = (input as { args?: Record<string, unknown> }).args
        return {
            ok: true,
            verdict: 'approve-required',
            taskId: 'task-c',
            ticketCode: 'AP-20261120-0010',
            reason: '已提交人工审核（单号 AP-20261120-0010）。',
        }
    }
    reg.register({
        moduleId: 'dasep.business',
        toolIds: [BUSINESS_TABLE_CREATE_TOOL, BUSINESS_TABLE_DELETE_TOOL, BUSINESS_TABLE_UPDATE_TOOL],
        dispatch: dispatch as never,
        executeLocal: async () => 'noop',
    } as never)
    const result = await actionOf(BUSINESS_TABLE_CREATE_TOOL).execute!(
        { table: 'openapi_oas-sys-mwin3zks-27t_api_archive_company_getlist', values: { company_name: 'AAA', company_description: 'BBB' } },
        undefined,
    )
    const out = result as Record<string, unknown>
    assert.equal(out.pending, true)
    assert.equal(out.ticketCode, 'AP-20261120-0010')
    // 建单依据：values 必须落在 `body`（effect-runner 从 args.body 还原 create 意图）
    assert.deepEqual(seenArgs?.body, { company_name: 'AAA', company_description: 'BBB' })
    assert.equal(seenArgs?.table, 'openapi_oas-sys-mwin3zks-27t_api_archive_company_getlist')
    assertPendingRender(BUSINESS_TABLE_CREATE_TOOL, out)
})
