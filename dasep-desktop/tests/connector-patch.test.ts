/**
 * connector-patch 纯函数测试：mcp 子行生成 / 专属 insert 块合并（增删改）—— 不碰磁盘。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ConnectorInstance } from '@dasep-ai/common'
import { MCP_ID_PREFIX, INSERT_HEAD, composePatch, isConnectorInsertBlock, mcpBlockOf, splitProfileBlocks } from '../src/lib/connector-patch.ts'

function inst(serverName: string, transport: ConnectorInstance['transport'], overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
    return {
        serverName,
        profileCode: 'mcp-memory',
        name: serverName,
        transport,
        config: transport === 'stdio' ? { command: 'mcp-server-memory', args: [], env: {} } : { url: 'http://127.0.0.1:3001/mcp', headers: {} },
        credentialRef: '',
        permissionPolicy: '',
        state: 'enabled',
        source: 'user',
        scope: 'user',
        risk: 'low',
        createdAt: 1,
        updatedAt: 1,
        ...overrides,
    }
}

test('mcpBlockOf：stdio 子行含 id 前缀 / serverName / transport / command / cwd js tag，缩进 4 空格', () => {
    const row = mcpBlockOf(inst('mcp-memory', 'stdio'))
    assert.ok(row.startsWith(`    - id: ${MCP_ID_PREFIX}mcp-memory`))
    assert.ok(row.includes('name: "@deepseek-ai/dsh-mcp-client"'))
    assert.ok(row.includes('serverName: "mcp-memory"'))
    assert.ok(row.includes('transport: "stdio"'))
    assert.ok(row.includes('command: "mcp-server-memory"'))
    assert.ok(row.includes('cwd: !!js process.cwd()'))
    for (const line of row.split('\n')) assert.ok(/^\s/.test(line), `子行必须缩进: ${line}`)
})

test('mcpBlockOf：http 子行含 url / headers，无 stdio 字段', () => {
    const row = mcpBlockOf(inst('remote-api', 'streamable-http', { config: { url: 'https://api.example.com/mcp', headers: { Authorization: 'Bearer x' } } }))
    assert.ok(row.includes('url: "https://api.example.com/mcp"'))
    assert.ok(row.includes('headers: {"Authorization":"Bearer x"}'))
    assert.ok(!row.includes('command:') && !row.includes('cwd:'))
})

test('isConnectorInsertBlock：全 connector 子行的 insert 块 → true；dev-all insert 块 / 混入块 → false', () => {
    assert.ok(isConnectorInsertBlock(`- insert:\n    - id: ${MCP_ID_PREFIX}memory\n      name: "@deepseek-ai/dsh-mcp-client"`))
    assert.ok(!isConnectorInsertBlock('- insert:\n    - id: dsh-workspace\n      name: "@deepseek-ai/dsh-workspace"'))
    // 混入 dev-all 子行的块不视为专属块（避免替换时误删 active-packages 行）
    assert.ok(!isConnectorInsertBlock(`- insert:\n    - id: dsh-workspace\n      name: "@deepseek-ai/dsh-workspace"\n    - id: ${MCP_ID_PREFIX}memory\n      name: "@deepseek-ai/dsh-mcp-client"`))
    assert.ok(!isConnectorInsertBlock('- id: dsh-workspace\n  name: "@deepseek-ai/dsh-workspace"'))
})

test('composePatch：空 patch 追加专属 insert 块；保留既有非 mcp 顶层块', () => {
    const text = `- id: dasep-settings-profile
  name: "@deepseek-ai/dsh-api-settings-controller"
  config:
    activeProfileId: "local"
`
    const out = composePatch(text, [inst('mcp-memory', 'stdio'), inst('remote-api', 'streamable-http')])
    assert.ok(out.startsWith(text), '既有非 mcp 顶层块原样保留')
    assert.ok(out.includes(INSERT_HEAD))
    assert.ok(out.includes(`- id: ${MCP_ID_PREFIX}mcp-memory`))
    assert.ok(out.includes(`- id: ${MCP_ID_PREFIX}remote-api`))
    assert.ok(out.indexOf('dasep-settings-profile') < out.indexOf(INSERT_HEAD))
})

test('composePatch：幂等（重复同步不产生重复块）；删实例后整块摘除', () => {
    const enabled = [inst('mcp-memory', 'stdio')]
    const once = composePatch('', enabled)
    const twice = composePatch(once, enabled)
    assert.equal(twice, once, '重复同步不产生重复块')

    const removed = composePatch(once, [])
    assert.ok(!removed.includes(MCP_ID_PREFIX) && !removed.includes(INSERT_HEAD))
})

test('composePatch：替换本模块专属 insert 块；dev-all 的 insert 块与其他顶层行原样保留', () => {
    const text = `# dev-all 生成
- insert:
    - id: dsh-workspace
      name: "@deepseek-ai/dsh-workspace"
- insert:
    - id: ${MCP_ID_PREFIX}stale
      name: "@deepseek-ai/dsh-mcp-client"
- id: dasep-settings-profile
  config:
    x: 1
`
    const out = composePatch(text, [inst('mcp-memory', 'stdio')])
    // dev-all 的 insert 块（无 connector 子行）原样保留
    assert.ok(out.includes('- id: dsh-workspace'))
    // 本模块专属块被替换：stale 移除、memory 加入
    assert.ok(out.includes(`- id: ${MCP_ID_PREFIX}mcp-memory`))
    assert.ok(!out.includes(`${MCP_ID_PREFIX}stale`))
    // 其他顶层行保留
    assert.ok(out.includes('- id: dasep-settings-profile'))
})

test('splitProfileBlocks：顶层块切分正确（含注释/空行段落并入前块）', () => {
    const text = `- id: a
  config: 1
# 注释行（非块）
- id: b
  config: 2

- id: c
`
    const blocks = splitProfileBlocks(text)
    assert.equal(blocks.length, 3)
    assert.ok(blocks[0]?.startsWith('- id: a'))
    assert.ok(blocks[1]?.startsWith('- id: b'))
    assert.ok(blocks[2]?.startsWith('- id: c'))
})
