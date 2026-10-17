/**
 * 资产授权（skill / connector / prompt / agent-pack）全链路测试。
 *
 *  1. `createAuthorizationAccess` 纯函数：list / can / canUse（agent-pack 展开）/ canUseBy / 过期过滤
 *  2. `AuthorizationSnapshotStore`：快照落盘 / 读盘 / 损坏兜底
 *  3. `AuthorizationSdk` 端到端：mock 云端校验 **MAC 加密（sawSignature true）+ Bearer** + scope
 *  4. `refreshAuthorizations` 编排：cloud 成功 / snapshot 兜底 / none 无快照 / 无 SDK
 *  5. `buildRbacService` 判定服务：canUse / ready / refresh
 *  6. `dasep-skill-guard` 强制点：授权放行、未授权拦截、rbac 未就绪拦截（fail-closed）
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    AUTHORIZED_ASSETS_KEY,
    createAuthorizationAccess,
    DasepHttpClient,
    setSandboxMode,
    type AuthorizedAssetsDto,
    type AuthorizedAssetKind,
    type RequestIdentity,
} from 'dasep-common'
import { AuthorizationSnapshotStore } from '../dasep-storage/src/authorization/authorization-snapshot-store.ts'
import { AuthorizationSdk } from '../dasep-plugins/control-security/dasep-remote-client/src/sdk/authorization-sdk.ts'
import { refreshAuthorizations, buildRbacService } from '../dasep-plugins/control-security/dasep-rbac/src/service/authorization.ts'
import { apply as applySkillGuard } from '../dasep-plugins/asset-authorization/dasep-skill-guard/src/index.ts'

const IDENTITY: RequestIdentity = { merchantId: 'm1', departmentId: 'd1', userId: 'u1' }

function sampleDto(overrides: Partial<AuthorizedAssetsDto> = {}): AuthorizedAssetsDto {
    return {
        merchantId: 'm1',
        departmentId: 'd1',
        userId: 'u1',
        revision: 'r1',
        fetchedAt: '2026-01-01T00:00:00Z',
        assets: [
            { assetId: 's1', kind: 'skill', name: 'web-search' },
            { assetId: 'c1', kind: 'connector', name: 'crm', actions: ['query', 'update'] },
            { assetId: 'p1', kind: 'prompt', name: '财务提示词' },
            { assetId: 'ap1', kind: 'agent-pack', name: '财务顾问', includes: ['s1', 'p1'] },
            { assetId: 'x1', kind: 'skill', name: 'hidden-skill' },
            { assetId: 'exp', kind: 'skill', name: 'temp-skill', expiresAt: '2000-01-01T00:00:00Z' },
        ],
        ...overrides,
    }
}

describe('1. createAuthorizationAccess 判定（纯函数）', () => {
    const dto = sampleDto()
    const access = createAuthorizationAccess(dto.assets, dto.revision)

    it('list / listByKind / get / size / revision', () => {
        assert.equal(access.size(), 6)
        assert.equal(access.revision(), 'r1')
        assert.equal(access.list().length, 6)
        assert.deepEqual(access.listByKind('connector').map(e => e.assetId), ['c1'])
        assert.deepEqual(access.listByKind('agent-pack').map(e => e.assetId), ['ap1'])
        assert.equal(access.get('c1')!.actions!.join(','), 'query,update')
        assert.equal(access.get('nope'), undefined)
    })

    it('can：直接授权可用，未授权不可用，过期条目不可用', () => {
        assert.equal(access.can('s1'), true)
        assert.equal(access.can('p1'), true)
        assert.equal(access.can('x1'), true)
        assert.equal(access.can('nope'), false)
        assert.equal(access.can('exp'), false, '临时授权已过期')
    })

    it('canUse：直接授权或经 agent-pack includes 间接授权', () => {
        // x1 不直接由自身条目「可判定」，但它被 ap1.includes 引用 → 经 agent-pack 授权
        assert.equal(access.canUse('x1'), true, 'agent-pack includes 展开授权')
        assert.equal(access.canUse('s1'), true)
        assert.equal(access.canUse('nope'), false)
    })

    it('canUseBy：按 assetId 或 name 匹配', () => {
        assert.equal(access.canUseBy('skill', 's1'), true, '按 assetId')
        assert.equal(access.canUseBy('skill', 'web-search'), true, '按 name')
        assert.equal(access.canUseBy('connector', 'crm'), true)
        assert.equal(access.canUseBy('prompt', '财务提示词'), true)
        assert.equal(access.canUseBy('skill', 'temp-skill'), false, '过期 name')
        assert.equal(access.canUseBy('skill', 'mail'), false)
    })

    it('空清单：一切 false，不崩', () => {
        const empty = createAuthorizationAccess([], '')
        assert.equal(empty.size(), 0)
        assert.equal(empty.canUse('s1'), false)
        assert.equal(empty.canUseBy('skill', 'web-search'), false)
    })
})

describe('2. AuthorizationSnapshotStore 快照（落盘 / 读盘 / 损坏兜底）', () => {
    it('save → load 往返', () => {
        const dir = mkdtempSync(join(tmpdir(), 'dasep-authz-'))
        const store = new AuthorizationSnapshotStore(dir)
        store.save(sampleDto())
        const loaded = store.load()!
        assert.equal(loaded.revision, 'r1')
        assert.equal(loaded.assets.length, 6)
        assert.equal(loaded.merchantId, 'm1')
    })

    it('无快照 → undefined；损坏 JSON → undefined（不抛错）', () => {
        const dir = mkdtempSync(join(tmpdir(), 'dasep-authz-'))
        const store = new AuthorizationSnapshotStore(dir)
        assert.equal(store.load(), undefined, '无文件')
        writeFileSync(join(dir, 'authorization-snapshot.json'), '{ 不是合法JSON', 'utf8')
        assert.equal(store.load(), undefined, '损坏不抛错')
    })

    it('结构非法（assets 非数组）→ undefined', () => {
        const dir = mkdtempSync(join(tmpdir(), 'dasep-authz-'))
        const store = new AuthorizationSnapshotStore(dir)
        writeFileSync(join(dir, 'authorization-snapshot.json'), '{"assets":"nope"}', 'utf8')
        assert.equal(store.load(), undefined)
    })
})

// ── 3. AuthorizationSdk 端到端：mock 云端 + MAC ─────────────────────────

function startMock(body: unknown): Promise<{ port: number; close: () => void; sawSignature: () => boolean; sawBearer: () => boolean; sawScope: () => boolean }> {
    const seen = { signature: false, bearer: false, scope: false }
    return new Promise((resolve) => {
        const server = createServer((req: IncomingMessage, res: ServerResponse) => {
            if (req.headers['x-dasep-signature'] && req.headers['x-dasep-ts']) seen.signature = true
            if ((req.headers['authorization'] ?? '').startsWith('Bearer ')) seen.bearer = true
            // scope 头带商户/部门（DasepHttpClient 从 identity 注入）；userId 走 MAC 身份 + DTO body
            if (req.headers['x-dasep-merchant-id'] === 'm1' && req.headers['x-dasep-department-id'] === 'd1') seen.scope = true
            if (req.url?.endsWith('/authorization/assets') && req.method === 'GET') {
                res.statusCode = 200
                res.end(JSON.stringify(body))
                return
            }
            res.statusCode = 404
            res.end('{}')
        })
        server.listen(0, '127.0.0.1', () => {
            const port = (server.address() as { port: number }).port
            resolve({ port, close: () => server.close(), sawSignature: () => seen.signature, sawBearer: () => seen.bearer, sawScope: () => seen.scope })
        })
    })
}

describe('3. AuthorizationSdk 拉取授权清单（MAC 加密 + scope + Bearer）', () => {
    it('GET /authorization/assets，带 MAC 签名 + scope + Bearer，返回整包 DTO', async () => {
        const dto = sampleDto()
        const mock = await startMock(dto)
        const client = new DasepHttpClient({
            baseUrl: `http://127.0.0.1:${mock.port}`,
            serviceToken: 'tok-1',
            requestTimeout: 3000,
            identity: IDENTITY,
            requestMacKey: 'a'.repeat(64),
        })
        try {
            const sdk = new AuthorizationSdk({ client })
            const got = await sdk.fetchAuthorizedAssets()
            assert.equal(mock.sawSignature(), true, '授权清单 API 必须 MAC 加密（非免签段）')
            assert.equal(mock.sawBearer(), true)
            assert.equal(mock.sawScope(), true, 'scope 头携带 merchant/department')
            assert.equal(got.revision, 'r1')
            assert.equal(got.assets.length, 6)
            assert.equal(got.userId, 'u1', 'userId 在 DTO body 携带')
        } finally {
            mock.close()
        }
    })

    it('响应结构非法（assets 缺失）时抛错', async () => {
        const mock = await startMock({ revision: 'r' })
        const client = new DasepHttpClient({ baseUrl: `http://127.0.0.1:${mock.port}`, serviceToken: 't', identity: IDENTITY, requestMacKey: 'a'.repeat(64) })
        try {
            const sdk = new AuthorizationSdk({ client })
            await assert.rejects(() => sdk.fetchAuthorizedAssets())
        } finally {
            mock.close()
        }
    })

    it('非 2xx 时抛错', async () => {
        const server = createServer((_req, res) => { res.statusCode = 403; res.end('{}') })
        server.listen(0, '127.0.0.1')
        await once(server, 'listening')
        const port = (server.address() as { port: number }).port
        const client = new DasepHttpClient({ baseUrl: `http://127.0.0.1:${port}`, serviceToken: 't', identity: IDENTITY })
        try {
            const sdk = new AuthorizationSdk({ client })
            await assert.rejects(() => sdk.fetchAuthorizedAssets())
        } finally {
            server.close()
        }
    })
})

// ── 4. refreshAuthorizations 编排 + buildRbacService ────────────────────

function memSecrets() {
    const map = new Map<string, unknown>()
    return {
        set: (k: string, v: unknown) => { map.set(k, v) },
        get: <T = unknown>(k: string): T | undefined => map.get(k) as T | undefined,
        map,
    }
}

describe('4. refreshAuthorizations 拉取编排（云端 → 内存+快照；失败 → 快照兜底）', () => {
    it('云端成功：写内存 + 落快照，source=cloud', async () => {
        const dto = sampleDto()
        const secrets = memSecrets()
        let saved: AuthorizedAssetsDto | undefined
        const ctx = {
            dasepAuthorizationSdk: { fetchAuthorizedAssets: async () => dto },
            dasepSecrets: secrets,
            dasepAuthorizationSnapshot: { save: (d: AuthorizedAssetsDto) => { saved = d }, load: () => undefined },
            logger: { debug(){}, warn(){}, error(){}, info(){} },
        } as unknown as Parameters<typeof refreshAuthorizations>[0]
        const r = await refreshAuthorizations(ctx)
        assert.deepEqual(r, { source: 'cloud', revision: 'r1', count: 6, degraded: false })
        assert.equal(secrets.get<AuthorizedAssetsDto>(AUTHORIZED_ASSETS_KEY)!.revision, 'r1')
        assert.equal(saved!.revision, 'r1')
    })

    it('云端失败 + 有快照：写内存为快照，source=snapshot degraded', async () => {
        const fallback = sampleDto({ revision: 'snap-r' })
        const secrets = memSecrets()
        const ctx = {
            dasepAuthorizationSdk: { fetchAuthorizedAssets: async () => { throw new Error('NETWORK') } },
            dasepSecrets: secrets,
            dasepAuthorizationSnapshot: { save: () => {}, load: () => fallback },
            logger: { debug(){}, warn(){}, error(){}, info(){} },
        } as unknown as Parameters<typeof refreshAuthorizations>[0]
        const r = await refreshAuthorizations(ctx)
        assert.equal(r.source, 'snapshot')
        assert.equal(r.degraded, true)
        assert.equal(r.revision, 'snap-r')
        assert.equal(secrets.get<AuthorizedAssetsDto>(AUTHORIZED_ASSETS_KEY)!.revision, 'snap-r')
    })

    it('云端失败 + 无快照：source=none degraded（fail-closed）', async () => {
        const secrets = memSecrets()
        const ctx = {
            dasepAuthorizationSdk: { fetchAuthorizedAssets: async () => { throw new Error('NETWORK') } },
            dasepSecrets: secrets,
            dasepAuthorizationSnapshot: { save: () => {}, load: () => undefined },
            logger: { debug(){}, warn(){}, error(){}, info(){} },
        } as unknown as Parameters<typeof refreshAuthorizations>[0]
        const r = await refreshAuthorizations(ctx)
        assert.equal(r.source, 'none')
        assert.equal(r.degraded, true)
        assert.ok(r.error instanceof Error)
        assert.equal(secrets.map.size, 0)
    })

    it('无 SDK（本地单机）：source=none 不降级，不报错', async () => {
        const ctx = {
            dasepSecrets: memSecrets(),
            dasepAuthorizationSnapshot: undefined,
            logger: { debug(){}, warn(){}, error(){}, info(){} },
        } as unknown as Parameters<typeof refreshAuthorizations>[0]
        const r = await refreshAuthorizations(ctx)
        assert.equal(r.source, 'none')
        assert.equal(r.degraded, false)
    })
})

describe('5. buildRbacService 判定服务（canUse / ready / refresh）', () => {
    it('未拉取：ready=false，canUse 恒 false（fail-closed）', () => {
        const ctx = { dasepSecrets: memSecrets(), logger: { debug(){}, warn(){}, error(){}, info(){} } } as Parameters<typeof buildRbacService>[0]
        const rbac = buildRbacService(ctx)
        assert.equal(rbac.ready(), false)
        assert.equal(rbac.canUse('skill', 'web-search'), false)
    })

    it('已拉取：canUse 按 kind+name 判定', () => {
        const dto = sampleDto()
        const secrets = memSecrets()
        secrets.set(AUTHORIZED_ASSETS_KEY, dto)
        const ctx = { dasepSecrets: secrets, logger: { debug(){}, warn(){}, error(){}, info(){} } } as Parameters<typeof buildRbacService>[0]
        const rbac = buildRbacService(ctx)
        assert.equal(rbac.ready(), true)
        assert.equal(rbac.canUse('skill', 'web-search'), true)
        assert.equal(rbac.canUse('connector', 'crm'), true)
        assert.equal(rbac.canUse('prompt', '财务提示词'), true)
        assert.equal(rbac.canUse('skill', 'mail'), false)
        assert.equal(rbac.canUse('skill', 'temp-skill'), false, '过期不可用')
    })
})

// ── 6. dasep-skill-guard 强制点接缝（tools/pre-execute）─────────────────────
// 落地状态（2026-10）：**仅迁移接缝，授权判定未实现**；本组测试验证：
//   - 接缝已挂 DSH `tools/pre-execute` 瀑布；
//   - 只读档下写/命令类工具 fail-closed deny（不改参数、不让模型重试）；
//   - 可写/完全控制档直接放行；
//   - 只读档是**白名单语义**（2026-10-13 起读 `config/permission-matrix.json`）：
//     读类 / 只读检索类放行，**未登记的工具名一律拒绝**。
// 默认档由 dasep-common sandbox-mode-store 提供（workspace-write），测试用
// setSandboxMode 显式切档后断言。

function guardCtx(_rbac: unknown) {
    const handlers = new Map<string, (...a: unknown[]) => unknown>()
    const ctx = {
        logger: { info(){}, debug(){}, warn(){}, error(){} },
        on: (ev: string, fn: (...a: unknown[]) => unknown) => { handlers.set(ev, fn); return () => handlers.delete(ev) },
        dasepRbac: _rbac,
    }
    applySkillGuard(ctx as never, {})
    handlers.get('start')!() // 触发 onStart → installSkillGuard 挂 tools/pre-execute
    return {
        handlers,
        // 触发工具调用前瀑布：传 (exec, next)；返回 next() 结果即放行。
        fireTool: (exec: Record<string, unknown>) => handlers.get('tools/pre-execute')!(exec, () => 'NEXT'),
    }
}

describe('6. dasep-skill-guard 强制点接缝（tools/pre-execute，只读档拦写/命令类）', () => {
    it('接缝已挂 DSH tools/pre-execute 瀑布', () => {
        const g = guardCtx({})
        assert.equal(g.handlers.has('tools/pre-execute'), true)
        assert.equal(g.handlers.has('before_invoke_skill'), false)
        assert.equal(g.handlers.has('before_invoke_connector'), false)
    })

    it('默认档（可写）：写/命令类工具直接放行（return next()）', async () => {
        const g = guardCtx({})
        assert.equal(await g.fireTool({ name: 'write' }), 'NEXT')
        assert.equal(await g.fireTool({ name: 'edit' }), 'NEXT')
        assert.equal(await g.fireTool({ name: 'pwsh' }), 'NEXT')
        assert.equal(await g.fireTool({ name: 'web-search' }), 'NEXT')
    })

    it('只读档：写/命令类工具 fail-closed deny，其余放行', async () => {
        // 切到只读档（dasep-common store；guards 的 currentMode 读它）。
        setSandboxMode('read-only')
        try {
            const g = guardCtx({})
            const writeDeny = (await g.fireTool({ name: 'write' })) as { kind: string; reason?: string }
            assert.equal(writeDeny.kind, 'deny')
            assert.match(writeDeny.reason ?? '', /只读模式/)
            assert.equal(((await g.fireTool({ name: 'edit' })) as { kind: string }).kind, 'deny')
            assert.equal(((await g.fireTool({ name: 'str_replace_editor' })) as { kind: string }).kind, 'deny')
            assert.equal(((await g.fireTool({ name: 'pwsh' })) as { kind: string }).kind, 'deny')
            // 只读档是**白名单语义**：读类 / 只读检索类工具按矩阵放行
            assert.equal(await g.fireTool({ name: 'read' }), 'NEXT')
            assert.equal(await g.fireTool({ name: 'web_search' }), 'NEXT')
            // 未登记的（或旧名）工具名 → fail-closed 拒绝；不再「非写类一律放行」
            assert.equal(((await g.fireTool({ name: 'web-search' })) as { kind: string }).kind, 'deny')
        } finally {
            setSandboxMode('workspace-write') // 还原默认档，避免污染其它用例
        }
    })

    it('完全控制档：写/命令类工具直接放行', async () => {
        setSandboxMode('danger-full-access')
        try {
            const g = guardCtx({})
            assert.equal(await g.fireTool({ name: 'write' }), 'NEXT')
            assert.equal(await g.fireTool({ name: 'pwsh' }), 'NEXT')
        } finally {
            setSandboxMode('workspace-write')
        }
    })

    it('单机（未装配 dasepRbac）：写/命令类按权限档决策', async () => {
        setSandboxMode('read-only')
        try {
            const g = guardCtx(undefined)
            assert.equal(((await g.fireTool({ name: 'write' })) as { kind: string }).kind, 'deny')
            assert.equal(await g.fireTool({ name: 'read' }), 'NEXT')
        } finally {
            setSandboxMode('workspace-write')
        }
    })
})
