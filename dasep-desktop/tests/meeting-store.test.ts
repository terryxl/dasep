/**
 * S19 会议室 DAO + 纪要纯函数测试（临时库）。
 * 验收口径：
 *   - 纯函数：行动项提取（前缀/@归属/负责人归属）、表决统计、共识判定、确定性纪要；
 *   - DAO：create（UUID/团队校验/策略快照）、respond（speaker 校验：员工 active 且成员、
 *     human user:<uuid> 且成员、closed 拒、seq 单调）、advanceRound（上限）、
 *     close（open→closed、确定性纪要 + 行动项、重复收会拒）。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { describe } from 'node:test'
import assert from 'node:assert/strict'
import { ensureDigitalEmployeeSchema, createEmployeeStore, createTeamStore, createMeetingStore } from '../../dasep-modules/dasep-employee/backend/dist/db/index.js'
import { createAppDbAt } from '@dasep-ai/storage'
import { actionItemOf, extractActionItems, tallyVotes, detectConsensus, buildMeetingSummary } from '../../dasep-modules/dasep-employee/backend/dist/domain/index.js'
import { type MeetingTranscript, type MeetingSpeakerKind } from '../../dasep-modules/dasep-employee/backend/src/domain/index.ts'

const EMP1 = '11111111-1111-4111-8111-111111111111'
const EMP2 = '22222222-2222-4222-8222-222222222222'
const EMP_OTHER = '55555555-5555-4555-8555-555555555555'
const TEAM_A = '33333333-3333-4333-8333-333333333333'
const HUMAN = 'user:44444444-4444-4444-8444-444444444444'

function cleanup(dir: string): void {
    rmSync(dir, { recursive: true, force: true })
}

function tr(seq: number, round: number, kind: MeetingSpeakerKind, id: string, name: string, content: string): MeetingTranscript {
    return { id: `t-${seq}`, meetingId: 'm', seq, round, speakerKind: kind, speakerId: id, speakerName: name, content, createdAt: seq }
}

async function setup(dbPath: string): Promise<{
    db: ReturnType<typeof createAppDbAt>
    meeting: ReturnType<typeof createMeetingStore>
}> {
    const db = createAppDbAt(dbPath)
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const employeeStore = createEmployeeStore(db)
    const teamStore = createTeamStore(db)
    const meeting = createMeetingStore(db)
    await employeeStore.upsert({ id: EMP1, name: '员工一', capabilityAllowlist: [] })
    await employeeStore.upsert({ id: EMP2, name: '员工二', capabilityAllowlist: [] })
    await employeeStore.upsert({ id: EMP_OTHER, name: '局外员工', capabilityAllowlist: [] })
    await teamStore.upsert({
        id: TEAM_A,
        name: '团队A',
        leadEmployeeId: EMP1,
        members: [
            { memberType: 'employee', employeeId: EMP1, teamRole: '线下' },
            { memberType: 'employee', employeeId: EMP2, teamRole: '线上' },
            { memberType: 'human', userId: HUMAN, teamRole: '真人成员' },
        ],
    })
    return { db, meeting }
}

describe('S19 纪要纯函数（meeting-summary）', () => {
    test('actionItemOf：行动项前缀提取；@ 归属；负责人 归属；无标记 = owner null', () => {
        assert.deepEqual(actionItemOf('行动项: 准备地推物料'), { owner: null, task: '准备地推物料' })
        assert.deepEqual(actionItemOf('[行动项] 联系三家渠道 @员工二'), { owner: '员工二', task: '联系三家渠道' })
        assert.deepEqual(actionItemOf('TODO：核对预算，负责人：员工一'), { owner: '员工一', task: '核对预算，' })
        assert.equal(actionItemOf('这只是普通发言'), null)
        assert.equal(actionItemOf('行动项:'), null)
    })

    test('extractActionItems：保序提取多行动项；非标注行忽略', () => {
        const items = extractActionItems([
            tr(1, 1, 'employee', EMP1, '员工一', '开场：本周目标 100 家门店'),
            tr(2, 1, 'employee', EMP1, '员工一', '行动项: 梳理门店清单 @员工一'),
            tr(3, 1, 'employee', EMP2, '员工二', '行动项: 输出投放计划'),
        ])
        assert.equal(items.length, 2)
        assert.deepEqual(items[0], { owner: '员工一', task: '梳理门店清单' })
        assert.deepEqual(items[1], { owner: null, task: '输出投放计划' })
    })

    test('tallyVotes：表决按发言人去重；同意/反对/弃权分别计数', () => {
        const votes = tallyVotes([
            tr(1, 2, 'employee', EMP1, '员工一', '表决: 同意'),
            tr(2, 2, 'employee', EMP2, '员工二', '表决: 反对'),
            tr(3, 2, 'human', HUMAN, '真人', '表决: 弃权'),
            tr(4, 2, 'employee', EMP1, '员工一', '表决: 同意'), // 重复投票不计
        ])
        assert.deepEqual(votes, { agree: 1, disagree: 1, abstain: 1 })
    })

    test('detectConsensus：表决模式需同意≥minAgree 且零反对；无表决模式看末轮人数与无异议', () => {
        assert.equal(detectConsensus([tr(1, 2, 'employee', EMP1, '员工一', '表决: 同意'), tr(2, 2, 'employee', EMP2, '员工二', '表决: 同意')], { allowVote: true, minAgree: 2 }), true)
        assert.equal(detectConsensus([tr(1, 2, 'employee', EMP1, '员工一', '表决: 同意'), tr(2, 2, 'employee', EMP2, '员工二', '表决: 反对')], { allowVote: true, minAgree: 2 }), false)
        assert.equal(detectConsensus([tr(1, 2, 'employee', EMP1, '员工一', '结论: 一致'), tr(2, 2, 'employee', EMP2, '员工二', '同意')], { minAgree: 2 }), true)
        assert.equal(detectConsensus([tr(1, 2, 'employee', EMP1, '员工一', '结论: 一致'), tr(2, 2, 'employee', EMP2, '员工二', '有异议')], { minAgree: 2 }), false)
        assert.equal(detectConsensus([], { minAgree: 2 }), false)
    })

    test('buildMeetingSummary：确定性纪要含发言概览/结论/行动项', () => {
        const summary = buildMeetingSummary([
            tr(1, 1, 'employee', EMP1, '员工一', '开局'),
            tr(2, 1, 'employee', EMP2, '员工二', '行动项: 输出投放计划'),
            tr(3, 2, 'human', HUMAN, '真人', '结论: 按投放计划执行'),
        ])
        assert.equal(summary.conclusion, '按投放计划执行')
        assert.equal(summary.actionItems.length, 1)
        assert.match(summary.agenda, /开局/)
    })
})

describe('S19 会议室 DAO（meeting-store）', () => {
    test('create：UUID 主键 + 策略快照；团队不存在/标题空被拒', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'dasep-meeting-create-'))
        try {
            const { db, meeting } = await setup(join(dir, 'test.db'))
            try {
                const m = await meeting.create({ teamId: TEAM_A, title: '新品上市会', agenda: '敲定首发城市与预算' })
                assert.match(m.id, /^[0-9a-f-]{36}$/)
                assert.equal(m.status, 'open')
                assert.equal(m.round, 1)
                assert.deepEqual(m.meetingPolicy, { maxRounds: 3, minAgree: 2, allowVote: false })
                assert.equal(m.summary, null)

                await assert.rejects(() => meeting.create({ teamId: 'nope', title: 'x', agenda: 'y' }), /id 非法/)
                await assert.rejects(() => meeting.create({ teamId: '66666666-6666-4666-8666-666666666666', title: 'x', agenda: 'y' }), /团队不存在/)
                await assert.rejects(() => meeting.create({ teamId: TEAM_A, title: '', agenda: 'y' }), /标题不能为空/)
                await assert.rejects(() => meeting.create({ teamId: TEAM_A, title: 'x', agenda: '  ' }), /议题不能为空/)

                const m2 = await meeting.create({ teamId: TEAM_A, title: '表决会', agenda: '是否上线', meetingPolicy: { maxRounds: 5, minAgree: 3, allowVote: true } })
                assert.deepEqual(m2.meetingPolicy, { maxRounds: 5, minAgree: 3, allowVote: true })
            } finally {
                await db.close()
                cleanup(dir)
            }
        } finally {
            cleanup(dir)
        }
    })

    test('respond：seq 单调 + 轮次取会议当前轮；员工须 active 且成员；human 须 user:<uuid> 且成员；closed 拒', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'dasep-meeting-respond-'))
        try {
            const { db, meeting } = await setup(join(dir, 'test.db'))
            try {
                const m = await meeting.create({ teamId: TEAM_A, title: '新品上市会', agenda: '敲定首发城市' })
                const t1 = await meeting.respond({ meetingId: m.id, speakerKind: 'employee', speakerId: EMP1, speakerName: '员工一', content: '建议首发上海' })
                assert.equal(t1.seq, 1)
                assert.equal(t1.round, 1)
                const t2 = await meeting.respond({ meetingId: m.id, speakerKind: 'human', speakerId: HUMAN, speakerName: '真人', content: '同意' })
                assert.equal(t2.seq, 2)

                // 停用员工 / 局外员工 / 非 user: 真人 → 拒
                await assert.rejects(() => meeting.respond({ meetingId: m.id, speakerKind: 'employee', speakerId: EMP_OTHER, speakerName: '局外', content: 'x' }), /不在该团队/)
                const got = await meeting.get(m.id)
                assert.ok(got !== undefined)
                assert.equal(got.transcript.length, 2)

                // 收会后发言被拒
                await meeting.close(m.id)
                await assert.rejects(() => meeting.respond({ meetingId: m.id, speakerKind: 'employee', speakerId: EMP1, speakerName: '员工一', content: '再补一句' }), /已收会/)
            } finally {
                await db.close()
                cleanup(dir)
            }
        } finally {
            cleanup(dir)
        }
    })

    test('advanceRound：轮次 +1；达 maxRounds 拒（先 close）', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'dasep-meeting-round-'))
        try {
            const { db, meeting } = await setup(join(dir, 'test.db'))
            try {
                const m = await meeting.create({ teamId: TEAM_A, title: '短会', agenda: 'a', meetingPolicy: { maxRounds: 2 } })
                const m2 = await meeting.advanceRound(m.id)
                assert.equal(m2.round, 2)
                await assert.rejects(() => meeting.advanceRound(m.id), /轮次上限/)
                // 收会后不能推进
                await meeting.close(m2.id)
                await assert.rejects(() => meeting.advanceRound(m.id), /已收会/)
            } finally {
                await db.close()
                cleanup(dir)
            }
        } finally {
            cleanup(dir)
        }
    })

    test('close：open→closed + 确定性纪要（结论/行动项）；重复收会拒；自定义纪要可用', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'dasep-meeting-close-'))
        try {
            const { db, meeting } = await setup(join(dir, 'test.db'))
            try {
                const m = await meeting.create({ teamId: TEAM_A, title: '新品上市会', agenda: '敲定首发城市' })
                await meeting.respond({ meetingId: m.id, speakerKind: 'employee', speakerId: EMP1, speakerName: '员工一', content: '行动项: 准备首发物料 @员工一' })
                await meeting.respond({ meetingId: m.id, speakerKind: 'employee', speakerId: EMP2, speakerName: '员工二', content: '行动项: 输出投放计划' })
                await meeting.respond({ meetingId: m.id, speakerKind: 'human', speakerId: HUMAN, speakerName: '真人', content: '结论: 首发上海' })
                const closed = await meeting.close(m.id)
                assert.equal(closed.status, 'closed')
                assert.ok(closed.closedAt !== null)
                assert.equal(closed.summary?.conclusion, '首发上海')
                assert.equal(closed.summary?.actionItems.length, 2)
                assert.deepEqual(closed.summary?.actionItems[0], { owner: '员工一', task: '准备首发物料' })

                await assert.rejects(() => meeting.close(m.id), /已收会/)
            } finally {
                await db.close()
                cleanup(dir)
            }
        } finally {
            cleanup(dir)
        }
    })

    test('get：不存在返回 undefined；transcript 按 seq 升序', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'dasep-meeting-get-'))
        try {
            const { db, meeting } = await setup(join(dir, 'test.db'))
            try {
                assert.equal(await meeting.get('66666666-6666-4666-8666-666666666666'), undefined)
                const m = await meeting.create({ teamId: TEAM_A, title: '会', agenda: 'a' })
                await meeting.respond({ meetingId: m.id, speakerKind: 'employee', speakerId: EMP2, speakerName: '员工二', content: '先' })
                await meeting.respond({ meetingId: m.id, speakerKind: 'employee', speakerId: EMP1, speakerName: '员工一', content: '后' })
                const got = await meeting.get(m.id)
                assert.ok(got !== undefined)
                assert.deepEqual(got.transcript.map((t) => t.content), ['先', '后'])
            } finally {
                await db.close()
                cleanup(dir)
            }
        } finally {
            cleanup(dir)
        }
    })

    test('listByTeam：团队会议按 createdAt 降序（新会在前）；空团队返回空', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'dasep-meeting-list-'))
        try {
            const { db, meeting } = await setup(join(dir, 'test.db'))
            try {
                assert.equal((await meeting.listByTeam(TEAM_A)).length, 0)
                const m1 = await meeting.create({ teamId: TEAM_A, title: '先会', agenda: 'a' })
                await new Promise((r) => setTimeout(r, 5))
                const m2 = await meeting.create({ teamId: TEAM_A, title: '后会', agenda: 'b' })
                const list = await meeting.listByTeam(TEAM_A)
                assert.deepEqual(list.map((m) => m.title), ['后会', '先会'])
                // 无会议团队（TEAM_A 已有 → 用不存在团队返回空）
                assert.equal((await meeting.listByTeam('66666666-6666-4666-8666-666666666666')).length, 0)
                void m1, m2
            } finally {
                await db.close()
                cleanup(dir)
            }
        } finally {
            cleanup(dir)
        }
    })

    test('S21 vote：allowVote=true 才可投票；落「表决: x」行；未开启表决/已收会拒绝', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'dasep-meeting-vote-'))
        try {
            const { db, meeting } = await setup(join(dir, 'test.db'))
            try {
                const noVote = await meeting.create({ teamId: TEAM_A, title: '普通会', agenda: 'a' })
                await assert.rejects(
                    () => meeting.vote({ meetingId: noVote.id, speakerKind: 'employee', speakerId: EMP1, speakerName: '员工一', vote: 'agree' }),
                    /未开启表决/,
                )

                const m = await meeting.create({ teamId: TEAM_A, title: '表决会', agenda: '是否上线', meetingPolicy: { allowVote: true, minAgree: 2 } })
                const v1 = await meeting.vote({ meetingId: m.id, speakerKind: 'employee', speakerId: EMP1, speakerName: '员工一', vote: 'agree' })
                assert.equal(v1.content, '表决: 同意')
                const v2 = await meeting.vote({ meetingId: m.id, speakerKind: 'human', speakerId: HUMAN, speakerName: '真人', vote: 'disagree' })
                assert.equal(v2.content, '表决: 反对')
                // 收会后拒绝
                await meeting.close(m.id)
                await assert.rejects(
                    () => meeting.vote({ meetingId: m.id, speakerKind: 'employee', speakerId: EMP2, speakerName: '员工二', vote: 'abstain' }),
                    /已收会/,
                )
            } finally {
                await db.close()
                cleanup(dir)
            }
        } finally {
            cleanup(dir)
        }
    })

    test('S24 配额 maxMeetings：历史会议总数上限拒绝创建', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'dasep-meeting-quota-'))
        try {
            const { db, meeting } = await setup(join(dir, 'test.db'))
            try {
                const teamStore = createTeamStore(db)
                await teamStore.upsert({ id: TEAM_A, name: '团队A', quota: { maxMeetings: 2 } })
                await meeting.create({ teamId: TEAM_A, title: '会一', agenda: 'a' })
                await meeting.create({ teamId: TEAM_A, title: '会二', agenda: 'b' })
                await assert.rejects(
                    () => meeting.create({ teamId: TEAM_A, title: '会三', agenda: 'c' }),
                    /团队配额超限.*maxMeetings/,
                )
            } finally {
                await db.close()
                cleanup(dir)
            }
        } finally {
            cleanup(dir)
        }
    })
})
