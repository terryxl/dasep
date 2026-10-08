/**
 * 归档契约类型（dasep-common 契约层）——**通用压缩/解压原语**。
 *
 * 定位：只声明类型与接口，不含任何 IO 实现——工具探测、压缩/解压执行、上传编排
 * 都在 dasep-core（见 core/archive 与 core/logs）。
 *
 * 放置规则：
 * - **通用原语**（工具探测 / Compress / Decompress 契约）→ 本文件，继续往这里加；
 * - **业务场景 DTO**（如「日志按日压缩上传」UploadDayLogs*）→ 同目录独立文件
 *   （`upload-day-logs.types.ts`），由 index.ts 统一再导出。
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
