/**
 * cron 极简解析测试：字段解析、匹配语义、nextCronRun 基准正确性。
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
    parseCron,
    parseCronField,
    cronMatches,
    nextCronRun,
} from '../dasep-common/src/utils/cron.ts'

describe('parseCronField', () => {
    it('通配与步进', () => {
        assert.equal(parseCronField('*', 0, 59).wildcard, true)
        assert.equal(parseCronField('*/15', 0, 59).step, 15)
    })
    it('单值 / 列表 / 范围', () => {
        assert.deepEqual([...parseCronField('30', 0, 59).values], [30])
        assert.deepEqual([...parseCronField('1,3,5', 0, 59).values].sort((a, b) => a - b), [1, 3, 5])
        assert.deepEqual([...parseCronField('10-12', 0, 23).values], [10, 11, 12])
    })
    it('非法输入抛错', () => {
        assert.throws(() => parseCronField('*/0', 0, 59), /步进非法/)
        assert.throws(() => parseCronField('5-2', 0, 59), /范围颠倒/)
        assert.throws(() => parseCronField('abc', 0, 59), /非法/)
    })
})

describe('parseCron / cronMatches', () => {
    it('5 字段校验：段数不对抛错', () => {
        assert.throws(() => parseCron('0 2 * *'), /5 字段/)
    })
    it('逐字段匹配', () => {
        const s = parseCron('30 2 * * 1') // 周一 02:30
        assert.equal(cronMatches(s, new Date(2026, 0, 5, 2, 30, 0)), true) // 2026-01-05 是周一
        assert.equal(cronMatches(s, new Date(2026, 0, 5, 2, 31, 0)), false)
        assert.equal(cronMatches(s, new Date(2026, 0, 5, 3, 30, 0)), false)
        assert.equal(cronMatches(s, new Date(2026, 0, 6, 2, 30, 0)), false) // 周二
    })
    it('dow 7 兼容为周日 0', () => {
        const s = parseCron('0 0 * * 7')
        const sunday = new Date(2026, 0, 4, 0, 0, 0) // 2026-01-04 是周日
        assert.equal(cronMatches(s, sunday), true)
    })
})

describe('nextCronRun', () => {
    it('每日整点：从 10:23 起下一次是 11:00', () => {
        const next = nextCronRun('0 * * * *', new Date(2026, 0, 5, 10, 23, 0))
        assert.deepEqual(next, new Date(2026, 0, 5, 11, 0, 0))
    })
    it('每分钟通配：下一分钟', () => {
        const next = nextCronRun('* * * * *', new Date(2026, 0, 5, 10, 23, 45))
        assert.deepEqual(next, new Date(2026, 0, 5, 10, 24, 0))
    })
    it('步进：*/15 分命中整刻', () => {
        const next = nextCronRun('*/15 * * * *', new Date(2026, 0, 5, 10, 7, 0))
        assert.deepEqual(next, new Date(2026, 0, 5, 10, 15, 0))
    })
    it('周字段：从周一 23:50 起下一次 02:30 是下周一', () => {
        const next = nextCronRun('30 2 * * 1', new Date(2026, 0, 5, 23, 50, 0)) // 周一深夜
        assert.equal(next.getDay(), 1)
        assert.equal(next.getHours(), 2)
        assert.equal(next.getMinutes(), 30)
        // 下一次周一：2026-01-12
        assert.deepEqual(next, new Date(2026, 0, 12, 2, 30, 0))
    })
    it('非法表达式或 5 年内无匹配抛错（不静默）', () => {
        assert.throws(() => nextCronRun('0 2 * * bad'), /字段非法/)
        assert.throws(() => nextCronRun('0 0 30 2 *'), /无匹配/) // 2 月无 30 日
    })
})
