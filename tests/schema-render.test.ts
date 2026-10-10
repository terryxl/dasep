/**
 * 渲染层纯函数单测 —— `node --test`，**不需要 jsdom、不需要 React、不需要起后端**。
 *
 * 覆盖两处「决定怎么画」的逻辑：
 *  - `display.ts`：值 → 文本口径（空值占位、千分位、货币、日期令牌、枚举 label）
 *  - `intent.ts`：意图补齐（行内动作补当前行主键）、可见性表达式、勾选集合运算
 *
 * 为什么只测纯函数：渲染器本身被切成「纯函数算 / 组件画」两半，把口径全部压到纯函数这一侧，
 * 就能用 `deepEqual` 覆盖掉绝大多数逻辑；组件侧只剩 JSX 拼装，由 `tsc` +
 * `.workbuddy/schema-preview.html` 人工核对兜底。
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
    displayBoolean,
    displayEnum,
    displayJson,
    displayText,
    formatDate,
    formatNumber,
    formatValue,
    isEmptyValue,
} from '../dasep-desktop/src/schema-form/display.ts'
import {
    isActionVisible,
    isSelected,
    recordId,
    resolveActionIntent,
    toggleSelection,
} from '../dasep-desktop/src/schema-form/intent.ts'

// ──────────────────────────────────────────────────────────── isEmptyValue / displayText

describe('display: 空值口径', () => {
    it('null / undefined / 空白串 / 空数组 / 空对象 视作空', () => {
        for (const value of [null, undefined, '', '   ', [], {}]) {
            assert.equal(isEmptyValue(value), true, `${JSON.stringify(value)} 应为空`)
        }
    })

    it('0 / false / "0" 不是空值（别把假值当空）', () => {
        for (const value of [0, false, '0', 'false']) {
            assert.equal(isEmptyValue(value), false, `${JSON.stringify(value)} 不应为空`)
        }
    })

    it('displayText：对象走紧凑 JSON，其余 String()，空值给占位', () => {
        assert.equal(displayText(null), '-')
        assert.equal(displayText(undefined), '-')
        assert.equal(displayText(''), '-')
        assert.equal(displayText(0), '0')
        assert.equal(displayText(false), 'false')
        assert.equal(displayText({ a: 1 }), '{"a":1}')
        assert.equal(displayText([1, 2]), '[1,2]')
    })

    it('displayText 可自定义占位', () => {
        assert.equal(displayText(null, '未填写'), '未填写')
    })
})

describe('display: JSON', () => {
    it('超长截断并加省略号', () => {
        const text = displayJson({ a: 'x'.repeat(80) }, 20)
        assert.equal(text.length, 20)
        assert.ok(text.endsWith('…'))
    })

    it('循环引用不抛异常，降级成占位', () => {
        const cyclic: Record<string, unknown> = {}
        cyclic.self = cyclic
        assert.equal(displayJson(cyclic), '-')
    })

    it('undefined 给占位，null 给 null', () => {
        assert.equal(displayJson(undefined), '-')
        assert.equal(displayJson(null), 'null')
    })
})

// ──────────────────────────────────────────────────────────── 数字

describe('display: 数字格式化', () => {
    it('默认原样输出数字', () => {
        assert.equal(formatNumber(42), '42')
        assert.equal(formatNumber('3.5'), '3.5')
    })

    it('thousands 分组', () => {
        assert.equal(formatNumber(1234567, 'thousands'), '1,234,567')
    })

    it('percent 原样加 %；ratio-percent 乘 100', () => {
        assert.equal(formatNumber(35, 'percent'), '35%')
        assert.equal(formatNumber(0.35, 'ratio-percent'), '35%')
    })

    it('currency 带符号 + 两位小数，缺省 CNY', () => {
        assert.equal(formatNumber(1234.5, 'currency'), '¥1,234.50')
        assert.equal(formatNumber(1234.5, 'currency:CNY'), '¥1,234.50')
        assert.equal(formatNumber(99, 'currency:USD'), '$99.00')
    })

    it('未收录币种退化成代码前缀', () => {
        assert.equal(formatNumber(10, 'currency:XYZ'), 'XYZ 10.00')
    })

    it('fixed:n 固定小数位', () => {
        assert.equal(formatNumber(1.5, 'fixed:2'), '1.50')
    })

    it('非数字降级成文本 / 占位', () => {
        assert.equal(formatNumber('abc'), 'abc')
        assert.equal(formatNumber(null), '-')
    })
})

// ──────────────────────────────────────────────────────────── 日期

describe('display: 日期格式化', () => {
    it('按令牌替换，非令牌字符原样保留', () => {
        const date = new Date(2026, 9, 10, 15, 4, 5)
        assert.equal(formatDate(date, 'yyyy-MM-dd HH:mm'), '2026-10-10 15:04')
        assert.equal(formatDate(date, 'yyyy/MM/dd'), '2026/10/10')
        assert.equal(formatDate(date, 'HH:mm:ss'), '15:04:05')
        assert.equal(formatDate(date, 'yy-M-d'), '26-10-10')
    })

    it('缺省格式为 yyyy-MM-dd HH:mm', () => {
        assert.equal(formatDate(new Date(2026, 0, 2, 3, 4)), '2026-01-02 03:04')
    })

    it('秒级时间戳自动升到毫秒', () => {
        assert.match(formatDate(1759999999, 'yyyy-MM-dd'), /^\d{4}-\d{2}-\d{2}$/)
    })

    it('ISO 字符串可解析', () => {
        assert.equal(formatDate('2026-10-10T00:00:00', 'yyyy-MM-dd'), '2026-10-10')
    })

    it('无法解析时降级成文本 / 占位', () => {
        assert.equal(formatDate('not-a-date'), 'not-a-date')
        assert.equal(formatDate(null), '-')
    })
})

// ──────────────────────────────────────────────────────────── 布尔 / 枚举 / 统一入口

describe('display: 布尔与枚举', () => {
    it('真假各种写法都认', () => {
        assert.equal(displayBoolean(true), '是')
        assert.equal(displayBoolean('1'), '是')
        assert.equal(displayBoolean(1), '是')
        assert.equal(displayBoolean(false), '否')
        assert.equal(displayBoolean('0'), '否')
        assert.equal(displayBoolean(0), '否')
        assert.equal(displayBoolean('maybe'), 'maybe')
    })

    it('枚举按 value 查 label（字符串宽松比较）', () => {
        const options = [
            { value: 'available', label: '在售' },
            { value: 'sold', label: '已售' },
        ]
        assert.equal(displayEnum('available', options), '在售')
        assert.equal(displayEnum('sold', options), '已售')
        assert.equal(displayEnum(7, [{ value: '7', label: '七' }]), '七')
    })

    it('枚举查不到回落通用文本；无 label 用 value', () => {
        assert.equal(displayEnum('unknown', [{ value: 'a', label: 'A' }]), 'unknown')
        assert.equal(displayEnum('a', [{ value: 'a' }]), 'a')
        assert.equal(displayEnum('a', undefined), 'a')
    })
})

describe('display: formatValue 统一入口', () => {
    it('除 json 外，空值一律给占位', () => {
        assert.equal(formatValue(null, 'text'), '-')
        assert.equal(formatValue('', 'number'), '-')
        assert.equal(formatValue(null, 'date'), '-')
        assert.equal(formatValue(false, 'boolean'), '否')
    })

    it('json 口径不吃空值占位（空对象 / null 如实显示）', () => {
        assert.equal(formatValue({}, 'json'), '{}')
        assert.equal(formatValue(null, 'json'), 'null')
    })

    it('按口径分派到对应格式化函数', () => {
        assert.equal(formatValue(1234.5, 'number', 'currency:CNY'), '¥1,234.50')
        assert.equal(formatValue(new Date(2026, 9, 10), 'date', 'yyyy-MM-dd'), '2026-10-10')
    })
})

// ──────────────────────────────────────────────────────────── 意图

describe('intent: 主键提取', () => {
    it('string / number 才算 id', () => {
        assert.equal(recordId({ id: 7 }, 'id'), 7)
        assert.equal(recordId({ id: 'p-1' }, 'id'), 'p-1')
        assert.equal(recordId({ id: { nested: true } }, 'id'), undefined)
        assert.equal(recordId({ other: 1 }, 'id'), undefined)
        assert.equal(recordId(undefined, 'id'), undefined)
    })

    it('rowKey 缺省用 id', () => {
        assert.equal(recordId({ id: 3 }), 3)
        assert.equal(recordId({ petId: 3 }, 'petId'), 3)
    })
})

describe('intent: 行内动作补齐主键', () => {
    const row = { id: 7, status: 'draft' }
    const deleteAction = {
        id: 'delete',
        label: '删除',
        intent: { kind: 'delete' },
        variant: 'danger',
        bind: 'record',
        disabled: false,
    } as const

    it('bind=record 时用当前行主键填 intent.id', () => {
        assert.deepEqual(resolveActionIntent(deleteAction, { record: row, rowKey: 'id' }), {
            kind: 'delete',
            id: 7,
        })
    })

    it('取不到主键时原样返回（不抛错）', () => {
        assert.deepEqual(resolveActionIntent(deleteAction, { record: {}, rowKey: 'id' }), { kind: 'delete' })
        assert.deepEqual(resolveActionIntent(deleteAction, {}), { kind: 'delete' })
    })

    it('非行内动作（无 bind）原样返回', () => {
        const toolbar = {
            id: 'create',
            label: '新建',
            intent: { kind: 'create' },
            variant: 'primary',
            disabled: false,
        } as const
        assert.deepEqual(resolveActionIntent(toolbar, { record: row, rowKey: 'id' }), { kind: 'create' })
    })

    it('detail / update / custom 也能补 id', () => {
        for (const kind of ['detail', 'update', 'custom'] as const) {
            const action = {
                id: kind,
                label: kind,
                intent: kind === 'custom' ? { kind, actionId: 'export' } : { kind },
                variant: 'default',
                bind: 'record',
                disabled: false,
            } as const
            const resolved = resolveActionIntent(action, { record: row, rowKey: 'id' }) as { id?: unknown }
            assert.equal(resolved.id, 7, `${kind} 应补上 id`)
        }
    })
})

describe('intent: 行内可见性', () => {
    it('无表达式恒可见', () => {
        assert.equal(isActionVisible({ id: 'a', label: 'a', intent: { kind: 'create' }, variant: 'default', disabled: false }), true)
    })

    it('按当前行求值', () => {
        const action = {
            id: 'edit',
            label: '编辑',
            intent: { kind: 'update' },
            variant: 'default',
            bind: 'record',
            visibleWhen: 'status == "draft"',
            disabled: false,
        } as const
        assert.equal(isActionVisible(action, { status: 'draft' }), true)
        assert.equal(isActionVisible(action, { status: 'published' }), false)
    })

    it('语法不认识时 fail-open（不藏按钮）', () => {
        const action = {
            id: 'x',
            label: 'x',
            intent: { kind: 'create' },
            variant: 'default',
            visibleWhen: 'a && (b || c)',
            disabled: false,
        } as const
        assert.equal(isActionVisible(action, {}), true)
    })
})

describe('intent: 勾选集合运算', () => {
    it('isSelected 字符串宽松比较', () => {
        assert.equal(isSelected([1, '2'], 1), true)
        assert.equal(isSelected(['1'], 1), true)
        assert.equal(isSelected([], 1), false)
        assert.equal(isSelected([1], undefined), false)
        assert.equal(isSelected(undefined, 1), false)
    })

    it('toggleSelection 勾选追加到末尾、取消保持顺序', () => {
        assert.deepEqual(toggleSelection([1, 2], 3, true), [1, 2, 3])
        assert.deepEqual(toggleSelection([1, 2, 3], 2, false), [1, 3])
        // 字符串形式的同一个 id 不该重复
        assert.deepEqual(toggleSelection(['1', 2], 1, false), [2])
        assert.deepEqual(toggleSelection([2], 1, true), [2, 1])
    })
})
