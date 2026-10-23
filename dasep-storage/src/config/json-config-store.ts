/**
 * JsonConfigStore —— IAppConfigStore 的 JSON 配置实现。
 * 每个 section 对应 configDir/<section>.json；key 支持点分路径（如 "ui.theme"）。
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import type { IAppConfigStore } from '@dasep-ai/common'

function fileOf(configDir: string, section: string): string {
    return join(configDir, `${section}.json`)
}

/** 深路径取值；不存在返回 undefined。 */
function dig(obj: unknown, path: string[]): unknown {
    let cur: unknown = obj
    for (const seg of path) {
        if (cur === null || typeof cur !== 'object') return undefined
        cur = (cur as Record<string, unknown>)[seg]
    }
    return cur
}

/** 深路径赋值（创建中间对象）。 */
function place(obj: Record<string, unknown>, path: string[], value: unknown): void {
    let cur = obj
    for (let i = 0; i < path.length - 1; i++) {
        const seg = path[i]!
        const next = cur[seg]
        if (next === null || typeof next !== 'object') {
            cur[seg] = {}
        }
        cur = cur[seg] as Record<string, unknown>
    }
    cur[path[path.length - 1]!] = value
}

/** 深路径删除。 */
function removeAt(obj: Record<string, unknown>, path: string[]): void {
    let cur: unknown = obj
    for (let i = 0; i < path.length - 1; i++) {
        if (cur === null || typeof cur !== 'object') return
        cur = (cur as Record<string, unknown>)[path[i]!]
    }
    if (cur !== null && typeof cur === 'object') {
        delete (cur as Record<string, unknown>)[path[path.length - 1]!]
    }
}

export class JsonConfigStore implements IAppConfigStore {
    readonly configDir: string

    constructor(configDir: string) {
        this.configDir = configDir
        mkdirSync(configDir, { recursive: true })
    }

    private readFileRaw(section: string): Record<string, unknown> {
        const p = fileOf(this.configDir, section)
        if (!existsSync(p)) return {}
        const text = readFileSync(p, 'utf8')
        if (!text.trim()) return {}
        const parsed = JSON.parse(text) // 非法 JSON 直接抛，便于及早暴露
        return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {}
    }

    private writeSection(section: string, obj: Record<string, unknown>): void {
        writeFileSync(fileOf(this.configDir, section), JSON.stringify(obj, null, 2) + '\n', 'utf8')
    }

    async read<T = Record<string, unknown>>(section: string): Promise<T | undefined> {
        const obj = this.readFileRaw(section)
        return Object.keys(obj).length === 0 ? undefined : obj as T
    }

    async get<T>(key: string, fallback?: T): Promise<T> {
        const [section, ...rest] = key.split('.')
        if (!section) return fallback as T
        const v = dig(this.readFileRaw(section), rest)
        return (v === undefined ? fallback : v) as T
    }

    async set<T>(key: string, value: T): Promise<void> {
        const [section, ...rest] = key.split('.')
        if (!section) return
        const obj = this.readFileRaw(section)
        place(obj, rest, value)
        this.writeSection(section, obj)
    }

    async write(section: string, value: unknown): Promise<void> {
        this.writeSection(section, value && typeof value === 'object' ? value as Record<string, unknown> : {})
    }

    async remove(key: string): Promise<void> {
        const [section, ...rest] = key.split('.')
        if (!section) return
        const obj = this.readFileRaw(section)
        removeAt(obj, rest)
        this.writeSection(section, obj)
    }
}
