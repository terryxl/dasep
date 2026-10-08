/**
 * 「日志按日压缩上传」业务 DTO（dasep-common 契约层）。
 *
 * 属于 archive 域的业务消费者之一（通用压缩/解压原语见 `archive.types.ts`）：
 * 业务语义 = 把 `~/.dasep/logs/<dateKey>` 压缩成 zip，再上传 SaaS；
 * 实现层在 dasep-core（`core/logs/upload.ts` 的 `uploadDayLogsToSaaS`）。
 *
 * 放置规则：**业务场景 DTO 放同目录独立文件**（本文件），
 * 通用原语放 `archive.types.ts`；index.ts 统一再导出。
 * 未来新的归档业务（如会话导出 zip）同法：`archive/<业务名>.types.ts`。
 */

import type { ArchiveToolKind } from './archive.types.ts'
import type { ILogger } from '../log/log.types.ts'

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
