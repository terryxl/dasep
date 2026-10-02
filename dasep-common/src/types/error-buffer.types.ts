import type { ErrorReportDto } from '../dtos/error-report.dto.ts'

/**
 * 错误缓冲存储契约（错误上报前落盘 `~/.dasep/log/error.json`）。
 *
 * 由 `dasep-storage/error/FileErrorStore` 实现；`dasep-core` ErrorReporter 只依赖本接口
 * （分层：core 不依赖 storage 具体实现）。缓冲为**有界 JSON 数组**，满 {@link MAX_ERROR_BUFFER} 条
 * 丢最旧；上传成功后 `clear()`。
 */
export interface IErrorBufferStore {
    /** 追加一条错误（落盘，追加前自动去重 + 裁剪到上限）。 */
    append(dto: ErrorReportDto): Promise<void>
    /** 读取全部缓冲（JSON 数组；为空返回 []）。 */
    list(): Promise<ErrorReportDto[]>
    /** 清空缓冲（上传成功后调用）。 */
    clear(): Promise<void>
    /** 当前缓冲条数。 */
    count(): Promise<number>
}

/** 缓冲条数上限（超限丢最旧，避免 error.json 无限膨胀）。 */
export const MAX_ERROR_BUFFER = 500
