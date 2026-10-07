/**
 * 商户全局配置 + 错误上传开关验证（node 直跑编译产物；执行目录：仓库根）。
 * 验证：resolveSaasBaseUrl 读 app.json → 拉取失败路径（不覆盖缓存）→ 本地 mock 成功路径
 * （errorUploadEnabled=false 进内存）→ ErrorReporter 动态开关（isUploadEnabled 控制是否落盘）。
 */
import { createServer } from 'node:http'
import { resolveSaasBaseUrl, refreshMerchantGlobalConfig, getMerchantGlobalConfig } from '../dasep-core/dist/index.js'
import { ErrorReporter } from '../dasep-core/dist/error/ErrorReporter.js'

const CONFIG_DIR = new URL('../config', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')

// A) baseUrl 配置驱动：应读到 config/app.json 的 saas.baseUrl（http://127.0.0.1:8787）
const saas = resolveSaasBaseUrl(CONFIG_DIR)
console.log(`[A] resolveSaasBaseUrl(config) = ${saas}（期望 http://127.0.0.1:8787）`)

// B) 拉取失败路径：8787 无服务 → ok=false，缓存保持 null
const r1 = await refreshMerchantGlobalConfig({ configDir: CONFIG_DIR })
console.log(`[B] refresh(失败) ok=${r1.ok} error=${(r1.error ?? '-').slice(0, 90)}`)
console.log(`[B] 失败后缓存 = ${String(getMerchantGlobalConfig())}（期望 null）`)

// C) 成功路径：本地 mock 返回 errorUploadEnabled=false
const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ errorUploadEnabled: false, featureFlags: { beta: true } }))
})
await new Promise((resolve) => server.listen(8788, '127.0.0.1', resolve))
const r2 = await refreshMerchantGlobalConfig({ baseUrl: 'http://127.0.0.1:8788' })
const cached = getMerchantGlobalConfig()
console.log(`[C] refresh(成功) ok=${r2.ok} config=${JSON.stringify(cached)}（期望 errorUploadEnabled=false）`)
server.close()

// D) ErrorReporter 动态开关：isUploadEnabled 决定是否落盘缓冲
const mkStore = (log) => ({
    append: async (d) => log.push(d),
    count: async () => log.length,
    list: async () => log,
    clear: async () => { log.length = 0 },
    dispose: async () => {},
})
const sOff = []
const sOn = []
const repOff = new ErrorReporter({ store: mkStore(sOff), isUploadEnabled: () => false })
const repOn = new ErrorReporter({
    store: mkStore(sOn),
    isUploadEnabled: () => true,
    getIdentity: () => ({ merchantId: 'm', departmentId: 'd', userId: 'u' }),
})
repOff.handleError({ scope: 'verify', source: 'app', message: 'off-error' })
repOn.handleError({ scope: 'verify', source: 'app', message: 'on-error' })
console.log(`[D] 开关=false 落盘数=${sOff.length}（期望 0）；开关=true 落盘数=${sOn.length}（期望 1）`)
console.log('[verify-merchant-config] 完成')
