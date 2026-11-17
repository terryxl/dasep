/**
 * 回归守卫（2026-11-17）：契约「验证」报错的两个坑。
 *
 * 现象：设置 → 业务系统 → 契约，选工作空间文件点「验证」，报
 *   `dsh rpc dasep-business/business/contractValidate: 文件不存在或不在允许目录内：E:\...\draft.yaml`
 * 两个独立问题：
 *  1. 错误信息带了 `dsh rpc <endpoint>: ` 技术前缀 —— 由通用 RPC 客户端 createDshRpc 拼接，
 *     对用户是噪音；endpoint 不该出现在面向用户的 message 里。
 *  2. 真正的报错原因：contractValidate 明明把 workspaceDir 传进了 validateSpecSource，
 *     但该函数签名不认 workspace、调用 resolveWorkspaceSpecPath 时也没透传 ⇒
 *     允许目录退回配置/cwd（不含当前会话工作空间）⇒ 工作空间里真实存在的文件被拒。
 *
 * 守卫用源码断言（不依赖 dist 是否构建），改动源码后无需真编即可拦截回归。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const rpcSrc = join(root, 'dasep-common', 'src', 'rpc', 'index.ts')
const contractImportSrc = join(
  root, 'dasep-modules', 'dasep-business', 'backend', 'src', 'openapi-forge', 'contract-import.ts',
)
const businessRpcSrc = join(
  root, 'dasep-modules', 'dasep-business', 'backend', 'src', 'business-rpc.ts',
)

test('通用 RPC 客户端错误消息不带 dsh rpc <endpoint> 技术前缀', () => {
  const code = readFileSync(rpcSrc, 'utf8')
  assert.doesNotMatch(
    code,
    /dsh rpc \$\{[^}]+\}:\s*\$\{[^}]+\}/,
    'createDshRpc 不得再拼 `dsh rpc <endpoint>: ` 前缀（端点信息对最终用户无意义）',
  )
  assert.match(
    code,
    /new Error\(full\.result\.error\.message\)/,
    '应直接以服务端业务 message 作为 Error.message',
  )
  // 等待重放判定依赖 message 正文（active Service … unavailable），不能被误删。
  assert.match(code, /SERVICE_UNAVAILABLE_RE/, '等待重放判定必须保留')
})

test('validateSpecSource 签名接受 workspace 并透传给路径校验', () => {
  const code = readFileSync(contractImportSrc, 'utf8')
  assert.match(
    code,
    /validateSpecSource\(input:\s*\{\s*text\?: string;\s*path\?: string;\s*workspace\?: string\s*\}/,
    '签名必须包含 workspace?: string，否则 business-rpc 传入的值会被 TS 结构类型静默丢弃',
  )
  assert.match(
    code,
    /resolveWorkspaceSpecPath\(input\.path,\s*input\.workspace\)/,
    '路径校验必须带上会话工作空间，否则工作空间内真实文件会被误判为不在允许目录',
  )
})

test('contractValidate 链路确实把会话工作空间传进 validateSpecSource', () => {
  const code = readFileSync(businessRpcSrc, 'utf8')
  // 截取 contractValidate 方法体，防止别人只改签名不改调用点。
  const m = /['"]business\/contractValidate['"]:\s*async[\s\S]*?\n\s{4}\},/.exec(code)
  assert.ok(m, '找不到 business/contractValidate 方法体')
  assert.match(m[0], /workspace:\s*ws/, 'contractValidate 必须透传 workspaceDir')
})
