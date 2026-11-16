/**
 * 清空 mom/yx-mes 的契约数据，**只保留「设置 · 业务系统」里的 永逊MES 一行**。
 *
 * 删什么：
 *   - `dasep_business_system_openapi` 里该系统的全部关联行（draft / committed）；
 *   - 已提交契约文件 `~/.dasep/openapi-forge/contracts/<system>/**`；
 *   - 工作区产物 `openapi-forge/yx-mes/`（build.json / coverage / contract 草稿）。
 * 不删什么：
 *   - `dasep_business_system` 的系统行（永逊MES + base_url）；
 *   - `~/.dasep/openapi-forge/secrets.json` 里的账号密码（加密凭据）。
 *
 * 跑法（backend 目录）：node scripts/forge-reset-mom.mjs
 */
import { existsSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createAppDbAt, forgeRoot } from '@dasep-ai/storage'
import { getDbRoot } from '@dasep-ai/common'
import { ensureBusinessSystemSchema, BusinessSystemStore } from '../src/openapi-forge/schema.ts'
import { setForgeDb } from '../src/openapi-forge/connector.ts'
import { businessChannelMethods } from '../src/business-rpc.ts'

const SYSTEM_CODE = 'yx-mes'

const db = createAppDbAt(join(getDbRoot(), 'dasep.db'))
await db.open()
await ensureBusinessSystemSchema(db)
setForgeDb(db)

const store = new BusinessSystemStore(db)
const rows = await store.listSystems()
console.log('[keep] 系统行:', rows.map((r) => `${r.id}/${r.system_code}/${r.base_url}`).join(' | ') || '(空)')

const target = rows.find((r) => r.system_code === SYSTEM_CODE)
if (!target) {
  console.log(`[abort] 找不到 system_code=${SYSTEM_CODE} 的系统行`)
  process.exit(1)
}

// ── ① 清关联行
const methods = businessChannelMethods()
const contracts = await store.listOpenApi(target.id)
console.log('[rows before]', contracts.map((c) => `${c.id}/${c.status}/${c.version}`).join(' | ') || '(无)')
for (const c of contracts) {
  const r = await methods['business/contractRemove']({ contractId: c.id })
  console.log(`[remove row ${c.id}]`, JSON.stringify(r))
}

// ── ② 清已提交契约文件
const committedDir = resolve(forgeRoot(), 'contracts', target.id)
if (existsSync(committedDir)) {
  rmSync(committedDir, { recursive: true, force: true })
  console.log('[rm committed]', committedDir, '-> gone =', !existsSync(committedDir))
} else {
  console.log('[rm committed] 不存在:', committedDir)
}

// ── ③ 清工作区产物（backend cwd 下）
for (const dir of ['openapi-forge/yx-mes', 'openapi-forge/mom-yx-app']) {
  const abs = resolve(process.cwd(), dir)
  if (existsSync(abs)) {
    rmSync(abs, { recursive: true, force: true })
    console.log('[rm workspace]', abs, '-> gone =', !existsSync(abs))
  } else {
    console.log('[rm workspace] 不存在:', abs)
  }
}

// ── ④ 复核
console.log('[rows after]', (await store.listOpenApi(target.id)).length)
console.log('[secrets] 保留:', existsSync(join(forgeRoot(), 'secrets.json')))
await db.close?.()
