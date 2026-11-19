/**
 * 回归：同一业务被拆成多条 RPC 接口时，左树**不能出现两个同名表单**。
 *
 * 现场（2026-11-19，用户截图：永逊MES 左树出现两个「车间」、两个「物料」）：
 * 这类国产接口的末段不是标准动词，归并键认不出来，于是同族被拆成两个资源：
 *   `/api/archive/line/getworkshoptree`  → 自成资源，标题取 x-i18n「车间」→ 与 workshop 重名
 *   `/api/archive/mat/getbykpn`          → 自成资源，标题「物料」→ 与 mat/getlist_v10 重名
 *   `/api/archive/mat/getlist_v10`       → 带版本后缀，精确动词匹配也失败
 * 修法：末段判动词时先去掉版本后缀，再允许「动词前缀打头」（get… / list… / query… / add…）。
 * 注意这不是「多次录制没合并」—— 同一 path+method 的两次录制会覆盖成一条，不会多一条。
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { groupKeyOf, mergeDerivedSpecs } from '../src/openapi-forge/reflect-catalog.ts'
import type { ResourceSpec } from '@dasep-ai/common'

function listSpec(id: string, title: string, path: string, fields: string[]): ResourceSpec {
  return {
    id,
    title,
    fields: fields.map((name) => ({ name, label: name, type: 'string' })),
    ops: { list: { target: { kind: 'http', method: 'GET', path } } },
    source: { kind: 'http', ref: 'test' },
  }
}

describe('归并键：RPC 风格末段（动词前缀 / 版本后缀）', () => {
  it('版本后缀与复合动词都剥掉，同族落到同一个键', () => {
    assert.equal(groupKeyOf(listSpec('a', '物料', '/api/archive/mat/getlist_v10', ['id'])), 'api/archive/mat')
    assert.equal(groupKeyOf(listSpec('b', '物料', '/api/archive/mat/getbykpn', ['id'])), 'api/archive/mat')
    assert.equal(groupKeyOf(listSpec('c', '线体', '/api/archive/line/getlistbypage', ['id'])), 'api/archive/line')
    assert.equal(groupKeyOf(listSpec('d', '车间', '/api/archive/line/getworkshoptree', ['id'])), 'api/archive/line')
  })

  it('真子资源不能被误并：末段不是动词类前缀时原样保留', () => {
    assert.equal(groupKeyOf(listSpec('e', '公司', '/api/archive/company/getlist', ['id'])), 'api/archive/company')
    assert.equal(
      groupKeyOf(listSpec('f', '公司下级', '/api/archive/company/subcompany/getlist', ['id'])),
      'api/archive/company/subcompany',
    )
    assert.equal(groupKeyOf(listSpec('g', '报表', '/api/archive/report/daily', ['id'])), 'api/archive/report/daily')
  })

  it('合并后左树同名条目归零，辅助查询被主查询吸收', () => {
    const merged = mergeDerivedSpecs([
      listSpec('mat_getlist', '物料', '/api/archive/mat/getlist_v10', ['id', 'kpn']),
      listSpec('mat_getbykpn', '物料', '/api/archive/mat/getbykpn', ['id', 'kpn']),
      listSpec('line_list', '线体', '/api/archive/line/getlistbypage', ['id', 'name']),
      listSpec('line_workshoptree', '车间', '/api/archive/line/getworkshoptree', ['id', 'name', 'children']),
      listSpec('workshop_list', '车间', '/api/archive/workshop/getlist', ['id', 'name']),
    ])

    const titles = merged.map((rs) => rs.title)
    assert.deepEqual(titles, ['物料', '线体', '车间'], '每个业务只应出现一次')
    assert.equal(new Set(titles).size, titles.length, '不能有同名条目')

    const mat = merged.find((rs) => rs.title === '物料')
    const line = merged.find((rs) => rs.title === '线体')
    // 集合查询优先：列表入口仍是真正的分页/列表接口，辅助查询不抢位
    assert.equal(mat?.ops.list?.target?.path, '/api/archive/mat/getlist_v10')
    assert.equal(line?.ops.list?.target?.path, '/api/archive/line/getlistbypage')
  })
})
