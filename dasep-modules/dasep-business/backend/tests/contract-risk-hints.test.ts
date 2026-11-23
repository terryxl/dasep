/**
 * 契约提交软提示（`openapi-forge/contract-risk-hints.ts`）。
 *
 * 守的是用户 2026-11-23 的口径：
 *   「提交 / 申请类端点如果没声明 x-risk-level，在契约提交时给一条软提示，
 *     别让用户事后才发现『我配了规则却没生效』」。
 *
 * 关键边界：
 *   - 只提示**写类**且**没标风险**的提交/申请类端点；
 *   - 不阻断（本文件只测"产不产提示"，落盘由 `contractCommit` 负责）；
 *   - 中文标题也能命中（录制出来的契约常用 `x-i18n.title` 而不是英文 path）。
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { submitRiskHints } from '../src/openapi-forge/contract-risk-hints.ts'

const spec = (paths: Record<string, unknown>): Record<string, unknown> => ({ openapi: '3.0.3', info: { title: 'x' }, paths })

describe('contract-risk-hints：提交 / 申请类端点未声明风险等级', () => {
    it('submit 端点没标 x-risk-level → 一条提示', () => {
        const hints = submitRiskHints(spec({
            '/api/voucher/submit': {
                post: { operationId: 'voucherSubmit', summary: '凭证提交' },
            },
        }))
        assert.equal(hints.length, 1)
        assert.match(hints[0]!, /POST \/api\/voucher\/submit/)
        assert.match(hints[0]!, /x-risk-level/)
    })

    it('已经声明 x-risk-level → 不提示（规则能命中，用户不会被误导）', () => {
        const hints = submitRiskHints(spec({
            '/api/voucher/submit': {
                post: { operationId: 'voucherSubmit', 'x-risk-level': 'high' },
            },
        }))
        assert.equal(hints.length, 0)
    })

    it('普通保存类端点不提示（避免把每一条 POST 都刷成警告）', () => {
        const hints = submitRiskHints(spec({
            '/api/voucher/draft': { post: { operationId: 'saveDraft', summary: '保存草稿' } },
            '/api/voucher/create': { post: { operationId: 'createVoucher' } },
        }))
        assert.equal(hints.length, 0)
    })

    it('只读方法永不提示（GET 就算叫 /apply 也只读）', () => {
        const hints = submitRiskHints(spec({
            '/api/apply/list': { get: { operationId: 'listApply' } },
        }))
        assert.equal(hints.length, 0)
    })

    it('中文标题命中（x-i18n.title 写「提交申请」）', () => {
        const hints = submitRiskHints(spec({
            '/api/anything': {
                post: { operationId: 'op1', 'x-i18n': { title: '提交申请' } },
            },
        }))
        assert.equal(hints.length, 1)
    })

    it('多个端点各提示一条（按路径顺序，便于逐条补声明）', () => {
        const hints = submitRiskHints(spec({
            '/api/a/apply': { post: { operationId: 'a' } },
            '/api/b/submit': { post: { operationId: 'b' } },
        }))
        assert.equal(hints.length, 2)
    })

    it('坏文档（paths 不是对象）→ 空数组，不抛', () => {
        assert.deepEqual(submitRiskHints({ paths: 'nope' }), [])
        assert.deepEqual(submitRiskHints({}), [])
    })
})
