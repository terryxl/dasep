/**
 * 字段标签对齐测试（`openapi-forge/compile.ts` 的 DOM 标签部分）。
 *
 * 守的口径：**只把页面上真实存在的文字挂到字段上**，对不上就不挂。
 * 这条是「自动补全接口信息」的安全底线 —— 一旦在这里允许模糊猜测，
 * 契约里的字段含义就会变成模型编的，而不是 DOM 证据。
 *
 * 跑法：`node --test tests/openapi-forge-labels.test.ts`
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { buildFieldLabels, labelKey, matchFieldLabels, type PageMeta } from '../src/openapi-forge/compile.ts'

test('labelKey：snake / camel / kebab 归一成同一键', () => {
  assert.equal(labelKey('plant_id'), 'plantid')
  assert.equal(labelKey('plantId'), 'plantid')
  assert.equal(labelKey('plant-id'), 'plantid')
  assert.equal(labelKey('PLANT_ID'), 'plantid')
})

test('buildFieldLabels：只有 label 有文字才收，同名先到先得', () => {
  const metas: PageMeta[] = [
    {
      url: '/admin/user',
      fields: [
        { name: 'plant_id', label: '工厂' },
        { name: 'user_name', label: '' },
        { name: 'roleId', label: '角色' },
      ],
    },
    { url: '/admin/role', fields: [{ name: 'plant_id', label: '厂区（重复）' }] },
  ]
  const map = buildFieldLabels(metas)
  assert.equal(map.get('plantid'), '工厂')
  assert.equal(map.get('roleid'), '角色')
  assert.equal(map.has('username'), false, '空标签不应入库')
})

test('matchFieldLabels：页面内标签优先，其次全局；对不上的字段直接不出现', () => {
  const global = new Map([
    ['plantid', '工厂'],
    ['rolename', '角色名'],
  ])
  const scoped = new Map([['plantid', '本页工厂']])

  const got = matchFieldLabels(['plant_id', 'role_name', 'unknown_field'], global, scoped)
  assert.deepEqual(got, { plant_id: '本页工厂', role_name: '角色名' })
  assert.equal('unknown_field' in got, false)
})

test('buildFieldLabels：表头的 data-col key 也能对上（组件库的唯一可靠线索）', () => {
  const metas: PageMeta[] = [
    {
      url: '/admin/user',
      columns: [
        { key: 'userid', label: '账号' },
        { key: '', label: '序号' },
        { key: 'dept_name', label: '所属部门' },
      ],
    },
  ]
  const map = buildFieldLabels(metas)
  assert.equal(map.get('userid'), '账号')
  assert.equal(map.get('deptname'), '所属部门')
  assert.equal(map.has(''), false, '没有 key 的表头不参与字段对齐')
})

test('没有采集到 DOM 时：空字典，不是报错', () => {
  assert.deepEqual(matchFieldLabels(['plant_id'], buildFieldLabels([])), {})
})

test('无 name/id 的表单字段（只有中文 label）不进标签表，也不污染空键', () => {
  // 永逊MES 实测：102 个输入框 0 个 name、0 个 id，字段只有 label。
  // 这类字段不能凭空变成「字段名=中文」，只能留作必填/结构的证据。
  const metas: PageMeta[] = [
    {
      url: '/archive/plant',
      form: true,
      fields: [
        { name: '', label: '工厂代码', source: 'form-item', control: 'input', required: true },
        { name: '', label: '工厂名称', source: 'form-item', control: 'input', required: true },
        { name: 'plant_notice', label: '宣导事项' },
      ],
    },
  ]
  const map = buildFieldLabels(metas)
  assert.equal(map.has(''), false, '空 name 不上键')
  assert.equal(map.has('工厂代码'), false, '中文 label 不能当成字段名')
  assert.equal(map.get('plantnotice'), '宣导事项', '有 name 的那条照常入表')
})
