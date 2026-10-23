/**
 * host —— 宿主可执行入口（dev:all / 单机桌面开发用）。
 *
 * 一键启动链里的第三个进程（另两个是 DSH 托管 + 桌面壳），职责：
 *  1. `startDasep`：建日志 → 装配 ctx 服务（secrets / config / 授权快照 / 偏好 / 命令 /
 *     UI 桥 / 网络 / 错误收口）→ **挂载 `dasep.patch.yml` 里全部 dasep 插件**；
 *  2. `ctx.start()`：触发 ready → 插件 onStart（如 dasep-manager 装配 `dasepFacade`）；
 *  3. `initSession`：初始化编排（模型配置 / 授权 / 权限 / 遥测就绪，单机自动 skip）。
 *
 * 运行方式（不编译，node 22 直接跑源码——host 的相对 import 全带 .ts 后缀）：
 *   node host/bin/start-host.ts
 * 退出：Ctrl+C / SIGTERM → 优雅停止（ctx.stop → vectors.close → 日志 flush → dispose）。
 *
 * 日志：统一走 dasep 日志体系（~/.dasep/logs/<日期>/app.log，scope=dasep-host / 各插件 id）；
 * 所有 catch 落日志且带 stack（见 ui-impl.zh.md §14）。
 */
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { MiniContext } from '../context.ts'
import { startDasep } from '../start.ts'
import { initSession } from '../init.ts'
import { startCloudLinkPublisher } from '../cloud-link.ts'
import { initDefaultLogger } from '@dasep-ai/common'
import { resolveConfigDir } from '../../dasep-storage/src/config/factory.ts'
import { setDocScanEnabled, loadConfig } from '../../dasep-plugins/ai-capability/dasep-doc-pipeline/src/index.ts'
import { isScopeScanning } from '../../dasep-plugins/ai-capability/dasep-doc-pipeline/src/service/scheduler.ts'
import { refreshMerchantGlobalConfig, getMerchantGlobalConfig } from '../../dasep-core/src/config/merchant-config.ts'

/** 仓库根（host/bin/start-host.ts → 上两级）。 */
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
/** 数据根（与 dasep-common 约定一致：用户主目录下 .dasep）。 */
const DATA = join(homedir(), '.dasep')

function errText(error: unknown): string {
    return error instanceof Error ? (error.stack ?? error.message) : String(error)
}

async function main(): Promise<void> {
    const ctx = new MiniContext()
    // 配置目录走 dev/prod 判定：dev（DASEP_ENV=dev，dev:all 已注入）读仓库 config/app.json；
    // prod 回落 ~/.dasep/config。docPipeline 开关（personal/tenant enabled，默认关）就在这份配置里。
    const configDir = resolveConfigDir()
    const started = await startDasep(ctx, {
        root: ROOT,
        configDir,
        authorizationSnapshotDir: join(DATA, 'storage'),
        preference: join(DATA, 'storage'),
    })
    const { logging, bootstrap, plugins, errorHandler } = started
    const hostLogger = logging.hostLogger
    // 绑定进程级默认日志器：本进程内 dasep-core 等库代码（merchant-config / archive / tools 等）
    // 未注入 logger 时统一回落这里（写 ~/.dasep/logs/<日期>/app.log），不再裸 console。
    initDefaultLogger(hostLogger)

    // 插件挂载结果：失败的逐条落日志（带 stack），不阻断
    const failed = plugins.filter((p) => !p.ok)
    if (failed.length > 0) {
        for (const f of failed) {
            hostLogger.error(`插件挂载失败: ${f.id} (${f.name})`, { error: f.error })
            console.error(`[host] 插件挂载失败: ${f.id}: ${errText(f.error)}`)
        }
    } else {
        hostLogger.info(`全部 ${plugins.length} 个插件挂载成功`)
    }

    // 触发 ready → 插件 onStart（dasep-manager 装配 dasepFacade 等）
    await ctx.start()
    hostLogger.info('ctx.start() 完成（插件 onStart 已执行）')

    // 商户全局配置（每次启动桌面版拉一次，放入内存）：读 app.json `saas.baseUrl`（dev=127.0.0.1:8787），
    // 管控客户端开关（当前为错误日志上传，默认上传 true）。失败不阻断，回落默认并落日志（带 stack）。
    const merchant = await refreshMerchantGlobalConfig({
        configDir,
        logger: hostLogger.child('merchant-config'),
    })
    if (merchant.ok) {
        hostLogger.info(`商户全局配置已拉取并缓存（errorUploadEnabled=${String(merchant.config?.errorUploadEnabled)}）`)
    } else {
        hostLogger.warn(`商户全局配置拉取失败（回落默认：错误日志上传开启）：${merchant.error ?? '未知原因'}`)
    }
    // 暴露给插件/UI（ctx.dasepMerchantConfig：get 读内存缓存 / refresh 重新拉取）
    ctx.provide('dasepMerchantConfig', {
        get: () => getMerchantGlobalConfig(),
        refresh: () => refreshMerchantGlobalConfig({
            configDir,
            logger: hostLogger.child('merchant-config'),
        }),
    })
    hostLogger.info('商户全局配置已暴露（ctx.dasepMerchantConfig：get/refresh）')

    // 云链接状态公告板：把「连上 SaaS 了吗」写成一份只读快照（+ 注册 ctx.dasepCloudLink）。
    // 真源是**本进程**的登录态单例 + 全局 HTTP 客户端，而界面由另一个进程（DSH，18818）托管，
    // 桥读不到这里的内存 —— 故由本进程周期重写公告板，DSH 侧桥按 TTL 读它。
    // 见 host/cloud-link.ts（写侧）与 dasep-desktop/host/dasep-cloud.ts（读侧）。
    const cloudLink = startCloudLinkPublisher(ctx, { configDir })
    hostLogger.info('云链接公告板已启动（每 10s 重写；判定结果见后续「云链接状态」日志）')

    // 初始化编排（单机自动 skip 云端步骤）
    const init = await initSession(ctx)
    hostLogger.info(`初始化编排完成：${init.steps.join(', ')}`)
    for (const e of init.errors) {
        hostLogger.error(`初始化步骤失败: ${e.step}`, { error: e.error })
    }

    // 暴露 doc-pipeline 扫描控制给 UI（经 ctx 服务，未来 UI 桥 / 桌面壳 IPC 消费）：
    //  - setEnabled(scope, bool)：用户 UI 打开/关闭开关 → 启动/停止该 scope 扫描（默认全关）
    //  - status(scope)：回显当前是否在扫描
    //  - config()：当前生效的 docPipeline 配置（含 enabled）
    ctx.provide('dasepDocScan', {
        setEnabled: (scope: 'personal' | 'tenant', enabled: boolean) =>
            setDocScanEnabled(ctx, scope, enabled),
        status: (scope: 'personal' | 'tenant') => isScopeScanning(scope),
        config: () => loadConfig(ctx),
    })
    hostLogger.info(
        `doc-pipeline 扫描控制已暴露（ctx.dasepDocScan：setEnabled/status/config；` +
        `当前 personal=${String(isScopeScanning('personal'))} tenant=${String(isScopeScanning('tenant'))}）`,
    )

    // 保持运行，等 SIGINT / SIGTERM 优雅退出
    await new Promise<void>((resolve) => {
        let exiting = false
        const shutdown = (signal: string): void => {
            if (exiting) return
            exiting = true
            console.log(`[host] 收到 ${signal}，优雅退出…`)
            void (async () => {
                try {
                    cloudLink.stop()
                } catch (error) {
                    hostLogger.error('cloudLink.stop 失败', { error })
                }
                try {
                    await ctx.stop()
                } catch (error) {
                    hostLogger.error('ctx.stop 失败', { error })
                }
                try {
                    await bootstrap.dasepVectors?.close()
                } catch (error) {
                    hostLogger.error('vectors.close 失败', { error })
                }
                try {
                    await logging.store.flush()
                    await logging.store.dispose()
                } catch (error) {
                    console.error(`[host] 日志收尾失败: ${errText(error)}`)
                }
                try {
                    errorHandler.dispose()
                } catch (error) {
                    console.error(`[host] errorHandler.dispose 失败: ${errText(error)}`)
                }
                resolve()
            })()
        }
        process.on('SIGINT', () => shutdown('SIGINT'))
        process.on('SIGTERM', () => shutdown('SIGTERM'))
    })
}

main().catch(async (error) => {
    console.error('[host] 启动失败:', errText(error))
    process.exit(1)
})
