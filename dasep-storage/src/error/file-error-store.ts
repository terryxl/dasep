/**
 * 错误缓冲落盘存储（dasep-storage / error）——`IErrorBufferStore` 实现。
 *
 * 落盘 `~/.dasep/log/error.json`（JSON 数组，UTF-8，无 BOM）。**每次操作全量读写**：
 * 文件小（上限 {@link MAX_ERROR_BUFFER} 条）且高频不高，简单可靠优先，不做增量追加。
 * 写用原子替换（临时文件 + rename），避免崩溃留下半截 JSON。
 */
import { promises as fs } from 'node:fs'
import type { ErrorReportDto, IErrorBufferStore } from 'dasep-common'
import { MAX_ERROR_BUFFER, getLogRoot } from 'dasep-common'

export interface FileErrorStoreOptions {
    /** error.json 的完整路径（含文件名）；缺省 `~/.dasep/log/error.json`。 */
    file?: string
}

/** 上传前去重 key（scope|message）。 */
function keyOf(dto: ErrorReportDto): string {
    return `${dto.scope}|${dto.message}`
}

function fileDir(file: string): string {
    const i = Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\'))
    return i < 0 ? '.' : file.slice(0, i)
}

export class FileErrorStore implements IErrorBufferStore {
    readonly file: string
    private constructor(file: string) {
        this.file = file
    }

    static async create(opts: FileErrorStoreOptions = {}): Promise<FileErrorStore> {
        const file = opts.file ?? `${getLogRoot()}/error.json`
        await fs.mkdir(fileDir(file), { recursive: true })
        return new FileErrorStore(file)
    }

    async append(dto: ErrorReportDto): Promise<void> {
        const list = await this.readList()
        // 去重：同 scope|message 已存在则替换为最新，避免同错重复堆积
        const key = keyOf(dto)
        const idx = list.findIndex(x => keyOf(x) === key)
        if (idx >= 0) list[idx] = dto
        else list.push(dto)
        // 裁剪到上限（丢最旧）
        if (list.length > MAX_ERROR_BUFFER) list.splice(0, list.length - MAX_ERROR_BUFFER)
        await this.writeList(list)
    }

    async list(): Promise<ErrorReportDto[]> {
        return this.readList()
    }

    async clear(): Promise<void> {
        await this.writeList([])
    }

    async count(): Promise<number> {
        return (await this.readList()).length
    }

    private async readList(): Promise<ErrorReportDto[]> {
        try {
            const text = await fs.readFile(this.file, 'utf8')
            const arr = JSON.parse(text)
            return Array.isArray(arr) ? (arr as ErrorReportDto[]) : []
        } catch {
            return [] // 文件不存在 / 半截 JSON → 按空处理（不抛，避免 error 上报自身炸）
        }
    }

    /** 原子写：临时文件 + rename（避免崩溃留下半截 JSON）。 */
    private async writeList(list: ErrorReportDto[]): Promise<void> {
        const tmp = `${this.file}.tmp`
        await fs.writeFile(tmp, JSON.stringify(list), 'utf8')
        await fs.rename(tmp, this.file)
    }
}
