/**
 * DASEP 工具 API 契约（dasep-common / types）——「壳 UI ↔ 桌面后台」的标准调用面。
 *
 * 定位：**独立于 DSH 既有机制**（不借用官方 @Remote / ctx.http / connection 等），
 * 由我们自己的 DSH 插件（dasep-desktop/host/dasep-tools.ts）在 webserver 上挂
 * prefix 路由 `/api/<channel>/*` 提供；**风格与 DSH 一致**（client-request / server-response
 * 信封 + `<channel>/<method>` 斜杠命名），前端经 src/dsh/client.ts 统一调用。
 *
 * 新增功能范式：
 *  1. 本文件加方法常量 + 请求/响应 DTO；
 *  2. dasep-core/src/tools/dasep-tools-controller.ts 实现 handler（能力在 core，与宿主解耦）；
 *  3. DSH 插件薄装配（已存在，无需改）；页面 client.ts 加方法。
 */

/** 工具 API 的 channel 命名空间（独立于官方 session/workspace/settings 等）。 */
export const DASEP_TOOLS_CHANNEL = 'dasep' as const

/** 工具 API 方法名（斜杠格式 `<namespace>/<method>`，与 DSH 端点风格一致）。 */
export const DASEP_TOOLS_METHODS = {
    /** 按日期压缩 ~/.dasep/logs/<dateKey> 目录并上传 SaaS（能力：dasep-core/logs/upload.ts）。 */
    uploadDayLogs: 'logs/uploadDay',
    /** 在宿主机文件管理器里定位一个路径（能力：dasep-core/tools/reveal-path.ts）。 */
    revealPath: 'fs/revealPath',
} as const

/** logs/uploadDay 请求参数（信封 payload.args）。日期支持 2026-10-07 / 2026-10-7 / 2026/10/7。 */
export interface UploadDayLogsArgs {
    date: string
}

/** fs/revealPath 请求参数（信封 payload.args）。 */
export interface RevealPathArgs {
    /** 宿主文件系统绝对路径（目录或文件）。 */
    path: string
}

/**
 * fs/revealPath 结果。
 *
 * **不**复用 DSH 的 `session/openWorkspacePath`：那条链路的 Windows 实现把原生进程
 * 以 `windowsHide: true`（= `SW_HIDE`）拉起，Explorer 窗口被隐藏创建 —— 进程起来了、
 * 还回 `{opened:true}`，屏幕上却什么都没有（症状：「点了没反应」）。本方法自己起进程。
 */
export interface RevealPathResult {
    /** 调用是否成功（路径不存在 / 平台不支持 / 命令非 0 退出 → false）。 */
    ok: boolean
    /** 是否已把目标交给文件管理器（成功时 true）。 */
    opened: boolean
    /** 原始路径（回显，便于前端提示与排障）。 */
    path: string
    /** 实际执行的命令（如 `explorer.exe /select,E:\x`），便于日志定位。 */
    command?: string
    /** 失败原因（`ok` 为假时给出）。 */
    error?: string
}

/** 工具 API 统一请求信封（与 DSH client-request 同构，页面侧调用此格式）。 */
export interface DshToolsRequestEnvelope {
    type: 'client-request'
    rpcId: string
    /** 形如 `dasep/logs/uploadDay`（channel 前缀见 {@link DASEP_TOOLS_CHANNEL}）。 */
    method: string
    payload: { args: Record<string, unknown> }
}

/** 工具 API 统一响应信封（与 DSH server-response 同构：result 为 {ok,value} 或 {ok:false,error}）。 */
export interface DshToolsResponseEnvelope<T = unknown> {
    type: 'server-response'
    rpcId: string
    result:
        | { ok: true; value: T }
        | { ok: false; error: { code: string; message: string; details: Record<string, unknown> } }
}
