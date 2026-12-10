import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveAfterTaskRef, looksLikeSameGoal } from '../dasep-modules/dasep-employee/backend/dist/collab-contract.js'

test('after 传标题 → 解析成前置 taskId（唯一命中）', () => {
    const candidates = [
        { id: 'aaa', title: 'H5 官网首页静态页面工程实现（Vue3+Vite+TS+SCSS）' },
        { id: 'bbb', title: 'H5 官网依赖安装、构建与本地预览验证，产出可静态部署 dist/' },
    ]
    // Lead 实际传的简写标题 —— 归一化后包含匹配，唯一命中第一条。
    assert.equal(resolveAfterTaskRef('H5 官网首页静态页面实现', candidates), 'aaa')
    // 精确标题
    assert.equal(resolveAfterTaskRef(candidates[1]!.title, candidates), 'bbb')
    // 合法 UUID 原样
    assert.equal(resolveAfterTaskRef('11111111-1111-1111-1111-111111111111', candidates), '11111111-1111-1111-1111-111111111111')
})

test('after 传标题 → 多条命中 / 无命中都不猜', () => {
    const candidates = [
        { id: 'aaa', title: 'H5 官网首页实现' },
        { id: 'bbb', title: 'H5 官网首页改版' },
    ]
    assert.equal(resolveAfterTaskRef('H5 官网首页', candidates), undefined)
    assert.equal(resolveAfterTaskRef('完全无关的活', candidates), undefined)
    assert.equal(resolveAfterTaskRef('', candidates), undefined)
})

test('真人拍板后 Lead 重复拆单 → 同目标判据命中', () => {
    const humanTitle = '根据工作目录下的相关文档，实现首页静态H5设计页'
    assert.equal(looksLikeSameGoal(humanTitle, 'H5 官网首页静态页面工程实现（Vue3+Vite+TS+SCSS）'), true)
    assert.equal(looksLikeSameGoal(humanTitle, '交付可静态部署的 H5 官网首页 dist/ 产物'), true)
})

test('真人拍板后同目标判据 → 不误伤无关任务', () => {
    const humanTitle = '根据工作目录下的相关文档，实现首页静态H5设计页'
    assert.equal(looksLikeSameGoal(humanTitle, '整理第三季度销售报表并导出 Excel'), false)
    assert.equal(looksLikeSameGoal(humanTitle, '给客户回复合同变更邮件'), false)
    assert.equal(looksLikeSameGoal(humanTitle, '部署后端服务到生产环境'), false)
})
