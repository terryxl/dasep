/**
 * 团队草案失败文案回归测试（2026-11-26）。
 *
 * 用户实报：模型通道直接失败（finish=error，正文 0 字）时，界面显示
 * 「模型两次都没能产出合格的团队方案，请描述得更具体」——把模型故障
 * 甩锅成用户描述问题。口径：
 *   - 模型通道失败必须命中 model-call-failed，而非 draft-failed / model-bad-json；
 *   - 文案明确「是模型没返回结果、不是描述不好」，描述不用改；
 *   - DSH 透出的「失败详情：CODE message」要带进气泡，方便定位；
 *   - 草案不合格（JSON 格式错）仍走 model-bad-json，不能被新规则误吞。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createTeamDraftJobSpec } from '../dasep-modules/dasep-employee/backend/dist/domain/dm-jobs/team-draft-job.js'
import { normalizeJobError } from '../dasep-modules/dasep-employee/backend/dist/domain/dm-jobs/errors.js'

// preview 不会被调用，只为构造 spec 传入。
const spec = createTeamDraftJobSpec(async () => {
    throw new Error('unreachable')
})

function normalize(raw: string) {
    return normalizeJobError(new Error(raw), spec as never)
}

test('模型通道失败（终止原因 error）命中 model-call-failed，不甩锅用户描述', () => {
    const r = normalize('团队草案生成失败：模型生成失败（终止原因：error）')
    assert.equal(r.code, 'model-call-failed')
    assert.match(r.replyText, /不是你的业务描述写得不好|描述不用改/)
    assert.match(r.replyText, /当前模型调用失败/)
    assert.doesNotMatch(r.replyText, /描述写得更具体|业务描述写得更具体/)
})

test('模型透出的失败原因被带进气泡', () => {
    const r = normalize(
        '团队草案生成失败：模型生成失败（终止原因：error；失败详情：CONTEXT_WINDOW_EXCEEDED context length 210000 exceeds 200000）',
    )
    assert.equal(r.code, 'model-call-failed')
    assert.match(r.replyText, /具体原因：CONTEXT_WINDOW_EXCEEDED/)
})

test('LLM 服务未就绪也走模型故障文案', () => {
    const r = normalize('团队草案生成失败：LLM 服务尚未就绪，请稍后重试')
    assert.equal(r.code, 'model-call-failed')
    assert.match(r.replyText, /模型调用失败/)
})

test('草案 JSON 不合格仍走 model-bad-json，不被模型故障规则误吞', () => {
    const r = normalize('团队草案生成失败：模型没有返回完整的 JSON')
    assert.equal(r.code, 'model-bad-json')
    assert.match(r.replyText, /不符合团队方案格式/)
})

test('无可用模型仍走 model-not-configured', () => {
    const r = normalize('团队草案生成失败：当前没有可用模型，无法生成团队方案')
    assert.equal(r.code, 'model-not-configured')
    assert.match(r.replyText, /设置 · 模型/)
})
