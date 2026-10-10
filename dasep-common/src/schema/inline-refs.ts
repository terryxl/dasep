/**
 * `$ref` 消解与组合式 schema 展平（纯函数，零依赖）。
 *
 * 只处理**内部引用**（`#/components/schemas/Foo` 这类 JSON Pointer），不联网、不读文件 ——
 * 跨文件 / 远程 ref 由 loader 先拉平再喂进来（见 `docs/dasep/schema-form.zh.md` §3.4）。
 *
 * 两个动作：
 *   1. `$ref` 就地替换为被引用节点（带循环检测，重复引用按值复制，不共享引用）；
 *   2. `allOf` 合并成单节点（`properties` / `required` 取并集）—— 这是生成器最常见的组合写法。
 *
 * 输出是一棵**全新的树**，绝不修改入参。
 */

import type { OpenApiSchema } from './openapi.types.ts'

export interface InlineOptions {
    /** 非致命问题的回调（未解析的 ref、循环引用）。缺省静默。 */
    onWarn?: (code: 'unresolved-ref' | 'circular-ref', message: string, at?: string) => void
    /** 循环链的最大长度保护（防恶意/异常文档），缺省 64。 */
    maxDepth?: number
}

const DEFAULT_MAX_DEPTH = 64

/** 判断是否是「可当对象处理」的普通对象。 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** `#/a/b~1c` → `['a', 'b/c']`（JSON Pointer 反转义）。 */
function parsePointer(ref: string): readonly string[] | null {
    if (!ref.startsWith('#/')) return null
    return ref
        .slice(2)
        .split('/')
        .map((seg) => seg.replace(/~1/g, '/').replace(/~0/g, '~'))
}

function lookupPointer(root: unknown, segments: readonly string[]): unknown {
    let cur: unknown = root
    for (const seg of segments) {
        if (!isPlainObject(cur) && !Array.isArray(cur)) return undefined
        cur = (cur as Record<string, unknown>)[seg]
        if (cur === undefined) return undefined
    }
    return cur
}

/** `allOf` 展平：properties / required 取并集，其余键后者覆盖前者。 */
function mergeAllOf(node: OpenApiSchema, children: OpenApiSchema[]): OpenApiSchema {
    const merged: Record<string, unknown> = {}
    const properties: Record<string, OpenApiSchema> = {}
    const required: string[] = []
    let sawProperties = false

    for (const part of children) {
        for (const [key, value] of Object.entries(part)) {
            if (key === 'properties') {
                Object.assign(properties, value as Record<string, OpenApiSchema>)
                sawProperties = true
            } else if (key === 'required') {
                for (const name of value as string[]) if (!required.includes(name)) required.push(name)
            } else if (key !== 'allOf') {
                merged[key] = value
            }
        }
    }

    // 节点自身的键（allOf 之外的兄弟键）优先级更高，最后写
    const siblings: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(node)) {
        if (key === 'allOf') continue
        if (key === 'properties') {
            Object.assign(properties, value as Record<string, OpenApiSchema>)
            sawProperties = true
        } else if (key === 'required') {
            for (const name of value as string[]) if (!required.includes(name)) required.push(name)
        } else {
            siblings[key] = value
        }
    }

    const out: Record<string, unknown> = { ...merged, ...siblings }
    if (sawProperties) out.properties = properties
    if (required.length) out.required = required
    return out as OpenApiSchema
}

/**
 * 消解内部 `$ref` 并展平 `allOf`。
 *
 * @param document 完整文档（指针解析的根）
 * @param node 待处理节点；缺省为整篇文档
 */
export function inlineRefs<T>(document: unknown, node?: unknown, options: InlineOptions = {}): T {
    const root = document
    const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH
    const warn = options.onWarn

    function walk(current: unknown, refStack: readonly string[], depth: number): unknown {
        if (depth > maxDepth) {
            warn?.('circular-ref', `引用嵌套超过 ${maxDepth} 层，已截断`, undefined)
            return {}
        }
        if (Array.isArray(current)) return current.map((item) => walk(item, refStack, depth + 1))
        if (!isPlainObject(current)) return current

        // ── $ref：内部引用就地展开；外部 / 无法解析 → 空对象（视作 any）
        const ref = current.$ref
        if (typeof ref === 'string') {
            const segments = parsePointer(ref)
            if (segments === null) {
                warn?.('unresolved-ref', `只支持内部引用，已忽略：${ref}`, ref)
                return { ...cloneSiblings(current, refStack, depth) }
            }
            if (refStack.includes(ref)) {
                warn?.('circular-ref', `循环引用，已就地截断：${ref}`, ref)
                return {}
            }
            const target = lookupPointer(root, segments)
            if (target === undefined) {
                warn?.('unresolved-ref', `指针未命中，已忽略：${ref}`, ref)
                return { ...cloneSiblings(current, refStack, depth) }
            }
            const resolved = walk(target, [...refStack, ref], depth + 1)
            // 3.1 允许 $ref 旁边带 description 之类的兄弟键，合并之
            const siblings = cloneSiblings(current, refStack, depth)
            if (isPlainObject(resolved)) return { ...resolved, ...siblings }
            return Object.keys(siblings).length ? { ...siblings } : resolved
        }

        // ── 普通节点：先深拷贝，再做 allOf 展平
        const out: Record<string, unknown> = {}
        for (const [key, value] of Object.entries(current)) {
            if (key === 'allOf') continue
            out[key] = walk(value, refStack, depth + 1)
        }

        const allOf = current.allOf
        if (Array.isArray(allOf)) {
            const parts = allOf.map((part) => walk(part, refStack, depth + 1)).filter(isPlainObject) as OpenApiSchema[]
            return mergeAllOf({ ...out, allOf: parts } as OpenApiSchema, parts)
        }
        return out
    }

    /** `$ref` 旁边的兄弟键（不含 `$ref` 本身），逐一往下走。 */
    function cloneSiblings(source: Record<string, unknown>, refStack: readonly string[], depth: number): Record<string, unknown> {
        const siblings: Record<string, unknown> = {}
        for (const [key, value] of Object.entries(source)) {
            if (key === '$ref') continue
            siblings[key] = walk(value, refStack, depth + 1)
        }
        return siblings
    }

    return walk(node === undefined ? document : node, [], 0) as T
}
