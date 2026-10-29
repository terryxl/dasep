/**
 * S18 团队聊天室 DAO 测试（临时库）。
 * 验收口径：send 校验（team 存在 / content 非空≤2000 / employee sender 须 active / human 须 user:<uuid>）；
 * 首屏最近 N 条 asc 时间线；before 游标取更早；UUID 主键。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { describe } from 'node:test'
import assert from 'node:assert/strict'
import { ensureDigitalEmployeeSchema, createEmployeeStore, createTeamStore, createChatStore } from '../../dasep-modules/dasep-employee/backend/dist/db/index.js'
import { createAppDbAt } from '@dasep-ai/storage'

const EMP1 = '11111111-1111-4111-8111-111111111111'
const EMP2 = '22222222-2222-4222-8222-222222222222'
const TEAM_A = '33333333-3333-4333-8333-333333333333'
const HUMAN = 'user:44444444-4444-4444-8444-444444444444'

function cleanup(dir: string): void {
    rmSync(dir, { recursive: true, force: true })
}

async function setup(dbPath: string): Promise<{
    db: ReturnType<typeof createAppDbAt>
    chat: ReturnType<typeof createChatStore>
}> {
    const db = createAppDbAt(dbPath)
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const employeeStore = createEmployeeStore(db)
    const teamStore = createTeamStore(db)
    const chat = createChatStore(db)
    await employeeStore.upsert({ id: EMP1, name: '员工一', capabilityAllowlist: [] })
    await employeeStore.upsert({ id: EMP2, name: '员工二', status: 'disabled', capabilityAllowlist: [] })
    await teamStore.upsert({
        id: TEAM_A,
        name: '团队A',
        members: [{ memberType: 'employee', employeeId: EMP1, teamRole: '角色一' }],
    })
    return { db, chat }
}

async function withDb<T>(dir: string, fn: (ctx: { db: ReturnType<typeof createAppDbAt>; chat: ReturnType<typeof createChatStore> }) => Promise<T>): Promise<T> {
    const { db, chat } = await setup(join(dir, 'test.db'))
    try {
        return await fn({ db, chat })
    } finally {
        await db.close()
        cleanup(dir)
    }
}

describe('S18 团队聊天室 DAO', () => {
    test('send：UUID 主键 + 时间线落库；employee 与 human 发件均受理', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'dasep-chat-send-'))
        try {
            await withDb(dir, async ({ chat }) => {
                const m1 = await chat.send({ teamId: TEAM_A, senderKind: 'employee', senderId: EMP1, senderName: '员工一', content: '物料清单已备齐' })
                assert.match(m1.id, /^[0-9a-f-]{36}$/)
                assert.equal(m1.senderKind, 'employee')
                assert.equal(m1.content, '物料清单已备齐')

                const m2 = await chat.send({ teamId: TEAM_A, senderKind: 'human', senderId: HUMAN, senderName: '市场负责人', content: '门店档期确认了吗？' })
                assert.equal(m2.senderKind, 'human')
                assert.equal(m2.senderId, HUMAN)

                const rows = await chat.listByTeam(TEAM_A)
                assert.equal(rows.length, 2)
                assert.deepEqual(rows.map((m) => m.content), ['物料清单已备齐', '门店档期确认了吗？'])
                assert.ok(m2.createdAt >= m1.createdAt)
            })
        } finally {
            cleanup(dir)
        }
    })

    test('send 校验：团队不存在 / 空消息 / 超长 / 停用员工 / 真人非 user:uuid → 拒', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'dasep-chat-valid-'))
        try {
            await withDb(dir, async ({ chat }) => {
                await assert.rejects(
                    chat.send({ teamId: '99999999-9999-4999-8999-999999999999', senderKind: 'human', senderId: HUMAN, senderName: 'x', content: 'h' }),
                    /团队不存在/,
                )
                await assert.rejects(
                    chat.send({ teamId: TEAM_A, senderKind: 'human', senderId: HUMAN, senderName: 'x', content: '   ' }),
                    /不能为空/,
                )
                await assert.rejects(
                    chat.send({ teamId: TEAM_A, senderKind: 'human', senderId: HUMAN, senderName: 'x', content: 'x'.repeat(2001) }),
                    /超长/,
                )
                // 停用员工不能发（防越权代表）
                await assert.rejects(
                    chat.send({ teamId: TEAM_A, senderKind: 'employee', senderId: EMP2, senderName: '员工二', content: 'x' }),
                    /未启用/,
                )
                await assert.rejects(
                    chat.send({ teamId: TEAM_A, senderKind: 'human', senderId: 'plain-user', senderName: 'x', content: 'x' }),
                    /user:<uuid>/,
                )
            })
        } finally {
            cleanup(dir)
        }
    })

    test('listByTeam：首屏最近 N 条 asc；before 游标取更早（不含自身）', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'dasep-chat-page-'))
        try {
            await withDb(dir, async ({ chat }) => {
                const ids: string[] = []
                for (let i = 0; i < 60; i += 1) {
                    const m = await chat.send({ teamId: TEAM_A, senderKind: 'human', senderId: HUMAN, senderName: '负责人', content: `消息${i}` })
                    ids.push(m.id)
                }
                // 首屏 limit=10 → 最近 10 条（消息50..59）asc
                const recent = await chat.listByTeam(TEAM_A, { limit: 10 })
                assert.equal(recent.length, 10)
                assert.equal(recent[0]!.content, '消息50')
                assert.equal(recent[9]!.content, '消息59')
                // before=消息50 → 更早 10 条（消息40..49）
                const older = await chat.listByTeam(TEAM_A, { before: recent[0]!.id, limit: 10 })
                assert.deepEqual(older.map((m) => m.content), ['消息40', '消息41', '消息42', '消息43', '消息44', '消息45', '消息46', '消息47', '消息48', '消息49'])
                // 极限游标（最旧消息）→ 空
                const edge = await chat.listByTeam(TEAM_A, { before: ids[0]!, limit: 10 })
                assert.equal(edge.length, 0)
            })
        } finally {
            cleanup(dir)
        }
    })
})
