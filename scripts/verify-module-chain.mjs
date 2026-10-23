/**
 * 端到端链路验证：先「自动化」模块走通（作为模板，验证后再铺其他模块）。
 *
 * 链路（两侧都验证真实源码）：
 *   后端  dasep-module-registry(src/index.ts) 扫描 dasep-modules → 命中 dasep-automation
 *         → 校验 refs 能力插件可用（patch.yml 清单）→ enable → enabled 事件
 *   前端  dasep-common 装配核心 + dasep-automation/frontend/index.ts
 *         → createApp 装配成功 → 注册 automation.editor / automation.menu
 *
 * 运行：node scripts/verify-module-chain.mjs
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const results = []
const ok = (name) => results.push(`  ✔ ${name}`)
const fail = (name, e) => { results.push(`  ✘ ${name}: ${e?.stack ?? e}`); process.exitCode = 1 }

// ---------- 后端链路 ----------
results.push('【后端】功能模块注册表链路')
try {
  const regUrl = pathToFileURL(join(root, 'dasep-plugins/control-security/dasep-module-registry/src/index.ts')).href
  const { apply } = await import(regUrl)
  const ctx = { dasepLogger: { info(){}, warn(){}, debug(){}, error(){} }, on(){}, off(){}, emit(){} }
  apply(ctx, {})

  const reg = ctx.moduleRegistry
  if (!reg) throw new Error('apply 后 ctx.moduleRegistry 未挂载')

  const modules = reg.list()
  const auto = modules.find((m) => m.id === 'dasep-automation')
  if (!auto) throw new Error(`未扫描到 dasep-automation；实际扫描到: ${modules.map((m) => m.id).join(',')}`)
  ok(`扫描到 dasep-automation（version=${auto.version}，refs=${auto.refs.join(',') || '无'}）`)

  // refs 能力插件可用性：patch.yml 能力插件清单
  const patch = readFileSync(join(root, 'dasep.patch.yml'), 'utf8')
  const caps = [...patch.matchAll(/- id:\s*(\S+)/g)].map((m) => m[1])
  const missing = (auto.refs ?? []).filter((r) => !caps.includes(r))
  if (missing.length) throw new Error(`自动化引用的能力插件缺失: ${missing.join(',')}`)
  ok(`自动化引用的能力插件（workflow/session/notify）均在 patch.yml 清单内`)

  let enabledEvent = false
  reg.on('enabled', (id) => { if (id === 'dasep-automation') enabledEvent = true })
  await reg.enable('dasep-automation')
  if (reg.status('dasep-automation').status !== 'enabled') throw new Error('enable 后状态非 enabled')
  if (!enabledEvent) throw new Error('enabled 事件未触发')
  ok('enable 成功 → 状态 enabled + enabled 事件触发')
} catch (e) { fail('后端链路', e) }

// ---------- 前端链路 ----------
results.push('【前端】bundle 装配链路')
try {
  const feUrl = pathToFileURL(join(root, 'dasep-modules/dasep-automation/frontend/index.ts')).href
  const autoBundle = (await import(feUrl)).default
  if (!autoBundle?.id) throw new Error('frontend/index.ts 未导出默认 bundle')

  const { assembleBundles, registry } = await import('@dasep-ai/common')
  const res = assembleBundles([autoBundle])
  if (!res.ok) throw new Error(`装配失败: ${JSON.stringify(res.failures)}`)
  if (!res.order.includes('dasep.automation')) throw new Error('装配顺序不含 dasep.automation')
  ok(`createApp 装配成功（order=${res.order.join(' → ') || '(空)'}）`)

  const ws = registry.workspaces().map((w) => w.id)
  const vs = registry.views().map((v) => v.id)
  const st = registry.settings().map((s) => s.id)
  if (!ws.includes('automation.editor')) throw new Error(`未注册 automation.editor；实际: ${ws.join(',')}`)
  if (!vs.includes('automation.menu')) throw new Error(`未注册 automation.menu；实际: ${vs.join(',')}`)
  if (!st.includes('automation.settings')) throw new Error(`未注册 automation.settings；实际: ${st.join(',')}`)
  ok('激活后注册页面：automation.editor（工作区）+ automation.menu（导航）+ automation.settings（设置页）')
} catch (e) { fail('前端链路', e) }

console.log('===== 自动化模块链路验证 =====')
console.log(results.join('\n'))
console.log(process.exitCode ? '==> 链路存在失败' : '==> 链路走通 ✅')
