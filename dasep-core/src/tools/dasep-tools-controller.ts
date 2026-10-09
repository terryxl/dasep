/**
 * DASEP 工具 API 控制器（dasep-core / tools）——壳 UI ↔ 桌面后台能力的统一出口。
 *
 * 形态仿 DSH 的 channel/method 组织（`dasep` + `logs/uploadDay` 等），但**独立实现**
 * （不依赖 DSH 运行时 / ctx.http / @Remote）：返回方法表，由 DSH 插件薄装配挂到
 * webserver 的 `/api/dasep/*`；同一控制器未来也可被 Tauri IPC 等其它宿主复用。
 * 新增功能：本文件加一个方法实现即可（契约先在 common/types/dsh-tools.types.ts 声明）。
 */
import type { ILogger, RevealPathArgs, RevealPathResult, UploadDayLogsArgs, UploadDayLogsResult } from 'dasep-common'
import { DASEP_TOOLS_CHANNEL, DASEP_TOOLS_METHODS, getDefaultLogger } from 'dasep-common'
import { uploadDayLogsToSaaS } from '../logs/upload.ts'
import { revealPath } from './reveal-path.ts'

export interface DasepToolsControllerOptions {
    /** 配置目录（dev=仓库 config / prod=~/.dasep/config；DSH 进程经 dev-all 注入 DASEP_CONFIG_DIR）。 */
    configDir?: string
    /** 日志器（未提供回落 console）。 */
    logger?: ILogger
}

export interface DasepToolsController {
    /** channel 名（契约见 common DASEP_TOOLS_CHANNEL，与 DSH 风格一致）。 */
    channel: typeof DASEP_TOOLS_CHANNEL
    /** 方法表：key = `<namespace>/<method>`（契约见 common DASEP_TOOLS_METHODS，单一事实源）。 */
    methods: {
        [DASEP_TOOLS_METHODS.uploadDayLogs]: (args: UploadDayLogsArgs) => Promise<UploadDayLogsResult>
        [DASEP_TOOLS_METHODS.revealPath]: (args: RevealPathArgs) => Promise<RevealPathResult>
    }
}

/** 创建工具 API 控制器（能力实现；每个方法内部 catch 落日志带 stack，不抛）。 */
export function createDasepToolsController(opts: DasepToolsControllerOptions = {}): DasepToolsController {
    // 日志统一走 ILogger（注入优先，缺省回落进程级默认 logger）；不带裸 console。
    const { configDir } = opts
    const logger = opts.logger ?? getDefaultLogger('dasep-tools')
    return {
        channel: DASEP_TOOLS_CHANNEL,
        methods: {
            [DASEP_TOOLS_METHODS.uploadDayLogs]: async (args) => {
                const date = typeof args?.date === 'string' && args.date.trim() !== '' ? args.date.trim() : ''
                if (!date) {
                    const error = new Error('缺少参数 date（如 2026-10-07）')
                    const msg = `[dasep-tools] logs/uploadDay 参数错误：${error.stack ?? error.message}`
                    logger.warn(msg)
                    return {
                        ok: false,
                        compressed: false,
                        uploaded: false,
                        dateKey: '',
                        logDir: '',
                        dirExists: false,
                        archivePath: '',
                        tool: undefined,
                        bytes: 0,
                        error: error.message,
                    }
                }
                // 压缩 + 上传全链路（失败不抛，结果结构见 common UploadDayLogsResult）
                return uploadDayLogsToSaaS(date, { configDir, logger })
            },
            // 在宿主机文件管理器里定位一个路径（侧栏「打开所在文件夹」）。
            // 实现见 tools/reveal-path.ts —— 关键差异是自己起进程时用 windowsHide:false，
            // 不像 vendor 那样把 Explorer 窗口隐藏创建（那就是「点了没反应」的成因）。
            [DASEP_TOOLS_METHODS.revealPath]: async (args) => {
                const path = typeof args?.path === 'string' ? args.path : ''
                const result = await revealPath(path)
                if (!result.ok) {
                    // 失败不抛（信封层照旧 ok:true 回传结果结构），但落一条日志便于排障。
                    logger.warn(`[dasep-tools] fs/revealPath 未成功：path=${path} err=${result.error ?? '未知'}`)
                }
                return result
            },
        },
    }
}
