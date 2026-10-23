/**
 * SaaS 控制面端点路径常量。
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
    API_PREFIX,
    PATH_ENTITLEMENT,
    PATH_HEALTH,
    PATH_MODEL_CONFIG,
    PATH_TENANT_DEK,
    endpointPath,
} from '@dasep-ai/common'

describe('1. endpointPath 拼接', () => {
    it('首段自动补前导斜杠', () => {
        assert.equal(endpointPath('health'), '/api/v1/health')
    })

    it('已带前导斜杠的段不重复加斜杠', () => {
        assert.equal(endpointPath('/health'), '/api/v1/health')
        assert.equal(endpointPath('models', '/config'), '/api/v1/models/config')
    })

    it('不产生双斜杠', () => {
        for (const p of [PATH_HEALTH, PATH_TENANT_DEK, PATH_MODEL_CONFIG, PATH_ENTITLEMENT]) {
            assert.doesNotMatch(p, /\/\//, `${p} 含双斜杠`)
            assert.equal(p.startsWith('/'), true, `${p} 缺前导斜杠`)
        }
    })

    it('不产生结尾斜杠', () => {
        for (const p of [PATH_HEALTH, PATH_TENANT_DEK, PATH_MODEL_CONFIG, PATH_ENTITLEMENT]) {
            assert.doesNotMatch(p, /\/$/, `${p} 含结尾斜杠`)
        }
    })

    it('无参时只返回前缀', () => {
        assert.equal(endpointPath(), API_PREFIX)
    })
})

describe('2. 端点常量', () => {
    it('全部挂在同一个版本前缀下', () => {
        for (const p of [PATH_HEALTH, PATH_TENANT_DEK, PATH_MODEL_CONFIG, PATH_ENTITLEMENT]) {
            assert.ok(p.startsWith(`${API_PREFIX}/`), `${p} 未挂在前缀下`)
        }
    })

    it('具体路径符合占位约定', () => {
        assert.equal(PATH_HEALTH, '/api/v1/health')
        assert.equal(PATH_TENANT_DEK, '/api/v1/tenant/dek')
        assert.equal(PATH_MODEL_CONFIG, '/api/v1/models/config')
        assert.equal(PATH_ENTITLEMENT, '/api/v1/entitlement')
    })

    it('端点之间不重复', () => {
        const all = [PATH_HEALTH, PATH_TENANT_DEK, PATH_MODEL_CONFIG, PATH_ENTITLEMENT]
        assert.equal(new Set(all).size, all.length, '存在重复端点')
    })
})

describe('3. 改版本前缀只动一处', () => {
    it('所有端点都由 API_PREFIX 派生', () => {
        // 端点不是各自拼字符串，而是统一走 endpointPath——这是「改前缀只改一处」的前提。
        assert.equal(PATH_HEALTH, endpointPath('health'))
        assert.equal(PATH_TENANT_DEK, endpointPath('tenant', 'dek'))
        assert.equal(PATH_MODEL_CONFIG, endpointPath('models', 'config'))
    })
})
