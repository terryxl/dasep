/**
 * 重建 mom-yx-app 契约 → 登记 → 提交成 committed（一次性数据修复脚本）。
 *
 * 背景：`backend/openapi-forge/mom-yx-app/` 这份产物目录在本机已被清掉，
 * 只剩工程侧的 native 规范（43 个接口）。全部走 forge 生产工具重跑，不手写 SQL、不手拼契约：
 *
 *   1) openapi_build_spec（evidence=native，source=规范原文）
 *   2) openapi_coverage_report（native 口径：页面数不可测，缺口如实列）
 *   3) openapi_write_contract（写 draft + 自动登记 dasep_business_system_openapi，status=draft）
 *   4) business/contractCommit（draft → committed，落 ~/.dasep/openapi-forge/contracts/）
 *
 * 跑法（backend 目录）：node scripts/forge-commit-mom.mjs
 */
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { createAppDbAt } from '@dasep-ai/storage'
import { getDbRoot } from '@dasep-ai/common'
import { ensureBusinessSystemSchema, BusinessSystemStore } from '../src/openapi-forge/schema.ts'
import { setForgeDb } from '../src/openapi-forge/connector.ts'
import { forgeTools } from '../src/openapi-forge/index.ts'
import { businessChannelMethods } from '../src/business-rpc.ts'

/**
 * 用**业务库里的真实系统编码**跑：该系统的 id 是 `sys-mwin3zks-27t`、编码是 `yx-mes`，
 * forge 的 systemId 只有等于其中之一才能自动登记（不会替你凭空造系统行）。
 */
const SYSTEM = 'yx-mes'
const SPEC_SRC =
  'E:\\BeijingProjects\\mes\\pigeon\\yx-app\\docs\\openapi\\mom-system-admin.openapi.yaml'

const tools = Object.fromEntries(forgeTools().map((t) => [t.name, t]))

// ── 0 库
const dbPath = join(getDbRoot(), 'dasep.db')
const db = createAppDbAt(dbPath)
await db.open()
await ensureBusinessSystemSchema(db)
setForgeDb(db)
const store = new BusinessSystemStore(db)
console.log('[systems]', (await store.listSystems()).map((s) => `${s.id}/${s.system_code}/${s.base_url}`).join(' | '))

if (!existsSync(SPEC_SRC)) {
  console.log('[abort] 规范原文不存在:', SPEC_SRC)
  process.exit(1)
}
const specText = readFileSync(SPEC_SRC, 'utf8')

// ── 1 编译
const built = await tools.openapi_build_spec.execute({ systemId: SYSTEM, evidence: 'native', source: specText }, {})
console.log('[build]', JSON.stringify({ ok: built.ok, endpoints: built.endpoints, risk: built.risk, enhanceMode: built.enhanceMode, error: built.error }))

// ── 2 覆盖报告（必跑）
const cov = await tools.openapi_coverage_report.execute({ systemId: SYSTEM, endpointCount: built.endpoints }, {})
console.log('[coverage]', JSON.stringify({ ok: cov.ok, ratio: cov.ratio, gaps: cov.gaps, mode: cov.mode, error: cov.error }))

// ── 3 draft + 登记
const written = await tools.openapi_write_contract.execute(
  { systemId: SYSTEM, systemName: '永逊MES · 系统管理' },
  {},
)
console.log('[write_contract]', JSON.stringify({
  ok: written.ok,
  version: written.manifest?.version,
  specHash: written.manifest?.specHash,
  recorded: written.recorded,
  recordedSystemId: written.recordedSystemId,
  recordNote: written.recordNote,
  error: written.error,
}))

// ── 4 提交
const systemId = written.recordedSystemId ?? (await store.listSystems())[0].id
const rows = await store.listOpenApi(systemId)
const draft = rows.find((r) => r.status === 'draft')
if (!draft) {
  console.log('[commit] 没有 draft 行：', JSON.stringify(rows.map((r) => ({ id: r.id, status: r.status }))))
} else {
  const methods = businessChannelMethods()
  console.log('[commit]', JSON.stringify(await methods['business/contractCommit']({ contractId: draft.id })))
}

const after = await store.listOpenApi(systemId)
console.log('[rows]', JSON.stringify(after.map((r) => ({ id: r.id, status: r.status, version: r.version, endpoints: r.endpoints, module: r.module_scope }))))
await db.close?.()
