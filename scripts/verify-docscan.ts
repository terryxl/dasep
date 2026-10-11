/**
 * 临时验证脚本：doc-pipeline 扫描开关（personal/tenant 独立，默认关）的**动态启停**。
 *
 * 用途（与宿主 `ctx.dasepDocScan` 暴露的是同一批方法）：
 *  - 初始：app.json 里 personal/tenant enabled=false → 都不在扫描；
 *  - enable('personal', true) → 启动个人库扫描（首扫 + 周期调度）；
 *  - disable('personal', false) → 停止。
 *
 * 运行：`node scripts/verify-docscan.ts`（DASEP_ENV=dev 读取仓库 config/app.json）。
 */
import { MiniContext } from '../host/context.ts'
import { fileURLToPath } from 'node:url'
import { createConfigStore } from '../dasep-storage/src/config/factory.ts'
import {
    setDocScanEnabled,
    loadConfig,
} from '../dasep-plugins/ai-capability/dasep-doc-pipeline/src/index.ts'
import { isScopeScanning } from '../dasep-plugins/ai-capability/dasep-doc-pipeline/src/service/scheduler.ts'

async function main(): Promise<void> {
    const ctx = new MiniContext()
    // 与宿主装配一致：dev 下读仓库 config/app.json
    ctx.provide('dasepConfig', createConfigStore({ configDir: fileURLToPath(new URL('../config', import.meta.url)) }))

    const cfg = await loadConfig(ctx)
    console.log('[verify] app.json docPipeline config =', JSON.stringify(cfg, null, 2))
    console.log('[verify] initial status ->', { personal: isScopeScanning('personal'), tenant: isScopeScanning('tenant') })

    const r1 = await setDocScanEnabled(ctx, 'personal', true)
    console.log('[verify] enable personal ->', JSON.stringify(r1))
    await new Promise((resolve) => setTimeout(resolve, 1500))
    console.log('[verify] personal scanning after 1.5s ->', isScopeScanning('personal'))

    const r2 = await setDocScanEnabled(ctx, 'personal', false)
    console.log('[verify] disable personal ->', JSON.stringify(r2))

    // tenant 开关独立：enable 后 immediate disable，确认独立生效
    const r3 = await setDocScanEnabled(ctx, 'tenant', true)
    console.log('[verify] enable tenant ->', JSON.stringify(r3))
    const r4 = await setDocScanEnabled(ctx, 'tenant', false)
    console.log('[verify] disable tenant ->', JSON.stringify(r4))

    process.exit(0)
}

void main().catch((err) => {
    console.error('[verify] FAILED:', err)
    process.exit(1)
})
