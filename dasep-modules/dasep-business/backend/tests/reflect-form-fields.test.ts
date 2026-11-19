/**
 * 回归：契约里的 `x-i18n.display.edit` → 新建 / 编辑**两套**字段集。
 *
 * 现场问题（2026-11-19）：永逊MES「公司A」页面点「新建」，弹窗把编辑才该有的
 * 7 个字段（所属公司、公司名称、修改人、最后修改、id、create_time、create_user）
 * 全画出来，且全部带必填星号。契约层其实是对的（`/add` 的 body 只有 2 个字段），
 * 错在视图层只拿到一份 `order`、而 `order` 是排序不是白名单。
 * 这里锁住「layoutOf 必须分别产出 createFields / editFields」。
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { layoutOf } from '../src/openapi-forge/reflect-catalog.ts'
import type { ResourceSpec } from '@dasep-ai/common'

const ADD = '/api/archive/company/add'
const UPDATE = '/api/archive/company/update'
const LIST = '/api/archive/company/getlist'

function contract(): Record<string, unknown> {
  return {
    paths: {
      [ADD]: {
        post: {
          'x-i18n': {
            fields: { company_name: '所属公司', company_description: '公司名称' },
            display: { edit: ['company_name', 'company_description'] },
          },
        },
      },
      [UPDATE]: {
        post: {
          'x-i18n': {
            fields: {
              company_name: '所属公司',
              company_description: '公司名称',
              modify_user: '修改人',
              modify_time: '最后修改',
            },
            display: {
              edit: ['id', 'company_name', 'company_description', 'create_user', 'create_time', 'modify_user', 'modify_time'],
            },
          },
        },
      },
      [LIST]: {
        post: {
          'x-i18n': {
            fields: { id: 'id', company_name: '所属公司', company_description: '公司名称', modify_user: '修改人1', modify_time: '最后修改' },
            display: { list: ['id', 'company_name', 'company_description', 'modify_user', 'modify_time'] },
            title: '公司A',
            titleSource: 'manual',
          },
        },
      },
    },
  }
}

function spec(): ResourceSpec {
  return {
    id: 'api/archive/company',
    title: '公司A',
    fields: [
      { name: 'id', label: 'id', type: 'string' },
      { name: 'company_name', label: '所属公司', type: 'string' },
      { name: 'company_description', label: '公司名称', type: 'string' },
      { name: 'create_user', label: 'create_user', type: 'string' },
      { name: 'create_time', label: 'create_time', type: 'string' },
      { name: 'modify_user', label: '修改人', type: 'string' },
      { name: 'modify_time', label: '最后修改', type: 'string' },
    ],
    ops: {
      create: { target: { kind: 'http', method: 'POST', path: ADD } },
      update: { target: { kind: 'http', method: 'POST', path: UPDATE } },
      list: { target: { kind: 'http', method: 'POST', path: LIST } },
    },
    source: { kind: 'http', ref: 'test' },
  }
}

describe('layoutOf：新建 / 编辑字段集分开', () => {
  it('createFields 只含 /add 的 2 个字段；editFields 剔除 id 与审计列后与新建一致', () => {
    const layout = layoutOf(contract(), spec())
    assert.ok(layout?.form, '应有 form 口径')
    assert.deepEqual(layout?.form?.createFields, ['company_name', 'company_description'])
    // `/update` 的 display.edit 有 7 项（id + 2 业务 + 4 审计），
    // 但 id / create_user / create_time / modify_user / modify_time 都不是「要填的字段」→ 剔掉
    assert.deepEqual(layout?.form?.editFields, ['company_name', 'company_description'])
  })

  it('把审计列剔干净后仍是业务字段（工厂的 remarks 这类要保留）', () => {
    const doc = contract()
    ;(doc.paths as Record<string, Record<string, Record<string, unknown>>>)[UPDATE].post['x-i18n'] = {
      fields: {
        plant_name: '工厂名称',
        remarks: '备注',
        modify_user: '修改人',
        modify_time: '最后修改',
      },
      display: { edit: ['id', 'plant_name', 'remarks', 'create_user', 'create_time', 'modify_user', 'modify_time'] },
    }
    const s = spec()
    s.fields = [
      { name: 'id', label: 'id', type: 'string' },
      { name: 'plant_name', label: '工厂名称', type: 'string' },
      { name: 'remarks', label: '备注', type: 'string' },
      { name: 'create_user', label: 'create_user', type: 'string' },
      { name: 'create_time', label: 'create_time', type: 'string' },
      { name: 'modify_user', label: '修改人', type: 'string' },
      { name: 'modify_time', label: '最后修改', type: 'string' },
    ]
    const layout = layoutOf(doc, s)
    assert.deepEqual(layout?.form?.editFields, ['plant_name', 'remarks'])
  })

  it('只有 update 有 display.edit 时不产出 createFields（新建退回整表，不瞎猜）', () => {
    const doc = contract()
    delete (doc.paths as Record<string, Record<string, Record<string, unknown>>>)[ADD].post['x-i18n']
    const layout = layoutOf(doc, spec())
    assert.equal(layout?.form?.createFields, undefined)
    assert.deepEqual(layout?.form?.editFields, ['company_name', 'company_description'])
  })
})
