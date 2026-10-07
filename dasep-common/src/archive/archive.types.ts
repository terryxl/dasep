/**
 * 归档 / 日志打包上传的契约类型（dasep-common 契约层）。
 *
 * 定位：只声明类型与接口，不含任何 IO 实现——
 * 工具探测、压缩/解压执行、上传编排都在 dasep-core（见 core/archive 与 core/logs）。
 * 消费方：core 的 uploadDayLogsToSaaS / host 插件 / 未来 UI「日志归档」页。
 */

import type { ILogger } from '../log/log.types.ts'

/** 压缩/解压工具种类。node-zip 为内置兜底（node zlib，无外部依赖，恒可用）。 */
export type ArchiveToolKind = '7z' | 'bsdtar' | 'zip' | 'unzip' | 'node-zip'

/** 探测到的可用工具（按优先级排序；path=null 表示内置兜底）。 */
export interface ArchiveToolInfo {
    kind: ArchiveToolKind
    /** 可执行文件绝对路径或 PATH 命令名；node-zip 为 null。 */
    path: string | null
    /** 展示名（含来源说明）。 */
    label: string
}

export interface CompressOptions {
    /** 指定工具；缺省 'auto' = 按探测优先级取第一个可用。 */
    tool?: ArchiveToolKind | 'auto'
    /** 日志器（未提供时回落 console）。 */
    logger?: ILogger
}

export interface CompressResult {
    ok: boolean
    archivePath?: string
    tool?: ArchiveToolKind
    /** 压缩包字节数（ok 时）。 */
    bytes?: number
    /** zip 内条目数（node-zip 实现时统计；外部工具可能缺省）。 */
    entries?: number
    error?: string
}

export interface DecompressOptions {
    tool?: ArchiveToolKind | 'auto'
    logger?: ILogger
}

export interface DecompressResult {
    ok: boolean
    outDir?: string
    entries?: number
    /** 实际使用的解压工具。 */
    tool?: ArchiveToolKind
    error?: string
}

export interface UploadDayLogsOptions {
    /** 日志器（未提供时回落 console）。 */
    logger?: ILogger
    /** 压缩工具选择，透传 compressDir。 */
    tool?: ArchiveToolKind | 'auto'
    /** SaaS API 基址（缺省按 configDir 读 app.json `saas.baseUrl`，再回落 constants 的 SAAS_API_BASE）。 */
    baseUrl?: string
    /** 配置目录（dev=仓库 config / prod=~/.dasep/config），供 baseUrl 缺省时解析 saas.baseUrl。 */
    configDir?: string
    /** 可选 bearer token（上传头 Authorization）。 */
    token?: string
}

export interface UploadDayLogsResult {
    ok: boolean
    /** 归一化日期键（YYYY-MM-DD），即 ~/.dasep/logs/<dateKey>。 */
    dateKey: string
    /** 被压缩的日志目录（~/.dasep/logs/<dateKey>）。 */
    logDir: string
    /** 日志目录是否存在（不存在 → ok=false 且不上传）。 */
    dirExists: boolean
    /** 压缩包路径（~/.dasep/logs/archive/<dateKey>.zip）。 */
    archivePath: string
    /** 实际使用的压缩工具。 */
    tool?: ArchiveToolKind
    /** 压缩是否成功。 */
    compressed: boolean
    /** 上传是否成功（云端可达且 2xx）。 */
    uploaded: boolean
    entries?: number
    bytes?: number
    error?: string
}
