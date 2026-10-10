/**
 * OpenAPI 3.x 文档的**最小**输入类型（纯类型，零依赖）。
 *
 * 刻意只声明编译真正用到的字段，其余一律 `unknown` / 索引签名 —— 好处有二：
 *  1. `dasep-common` 不引 `openapi-types` 之类依赖（保持 `dependencies: {}`）；
 *  2. 上游文档多带厂商扩展（`x-*`）也能喂进来，不会因类型过窄被挡。
 *
 * 注意：本层**不负责**拉取与 YAML 解析（那是 IO，留在 host 插件 / `dasep-core`）。
 * 调用方把 URL / 文件 / 文本先变成这里的 `OpenApiDocument` 再交进来。
 */

/** JSON Schema 片段（OpenAPI 3.0 用 `nullable`，3.1 用 `type: [..., 'null']`，两者都接受）。 */
export interface OpenApiSchema {
    type?: string | readonly string[]
    format?: string
    title?: string
    description?: string
    default?: unknown
    example?: unknown
    enum?: readonly unknown[]
    const?: unknown
    nullable?: boolean
    readOnly?: boolean
    writeOnly?: boolean
    deprecated?: boolean
    /** `#/components/schemas/Foo` 或外部地址；由 `inlineRefs()` 在编译前消解 */
    $ref?: string
    items?: OpenApiSchema
    properties?: Readonly<Record<string, OpenApiSchema>>
    required?: readonly string[]
    additionalProperties?: boolean | OpenApiSchema
    allOf?: readonly OpenApiSchema[]
    oneOf?: readonly OpenApiSchema[]
    anyOf?: readonly OpenApiSchema[]
    minimum?: number
    maximum?: number
    exclusiveMinimum?: number | boolean
    exclusiveMaximum?: number | boolean
    multipleOf?: number
    minLength?: number
    maxLength?: number
    pattern?: string
    minItems?: number
    maxItems?: number
    /** 枚举项展示名（部分生成器输出） */
    'x-enum-labels'?: readonly string[]
    [key: string]: unknown
}

/** 参数 / 请求体的包裹结构。 */
export interface OpenApiMediaType {
    schema?: OpenApiSchema
    example?: unknown
}

export interface OpenApiParameter {
    name: string
    in: 'path' | 'query' | 'header' | 'cookie'
    required?: boolean
    description?: string
    schema?: OpenApiSchema
    deprecated?: boolean
    example?: unknown
}

export interface OpenApiRequestBody {
    required?: boolean
    description?: string
    content?: Readonly<Record<string, OpenApiMediaType>>
}

export interface OpenApiResponse {
    description?: string
    content?: Readonly<Record<string, OpenApiMediaType>>
}

export interface OpenApiOperation {
    operationId?: string
    summary?: string
    description?: string
    tags?: readonly string[]
    deprecated?: boolean
    parameters?: readonly OpenApiParameter[]
    requestBody?: OpenApiRequestBody
    responses?: Readonly<Record<string, OpenApiResponse>>
}

/** 一个 path 下按 HTTP method 展开。 */
export interface OpenApiPathItem {
    get?: OpenApiOperation
    put?: OpenApiOperation
    post?: OpenApiOperation
    delete?: OpenApiOperation
    patch?: OpenApiOperation
    options?: OpenApiOperation
    head?: OpenApiOperation
    parameters?: readonly OpenApiParameter[]
    [key: string]: unknown
}

/** 已解析好的 OpenAPI 文档（JSON 对象）。 */
export interface OpenApiDocument {
    openapi?: string
    swagger?: string
    info?: { title?: string; version?: string; description?: string } & Record<string, unknown>
    servers?: readonly { url?: string; description?: string }[]
    paths: Readonly<Record<string, OpenApiPathItem>>
    components?: {
        schemas?: Readonly<Record<string, OpenApiSchema>>
        parameters?: Readonly<Record<string, OpenApiParameter>>
    }
    tags?: readonly { name?: string; description?: string }[]
    [key: string]: unknown
}

/** 编译选项。 */
export interface DeriveOptions {
    /**
     * 服务标识，只用于拼 `ResourceSpec.id` 与 `source.ref`（如 `petstore`）。
     * 缺省取 `servers[0].url`，再缺省 `'default'`。
     */
    serverId?: string
    /** 只编译这些路径前缀（精确匹配或以 `前缀/` 开头）；缺省全量。 */
    include?: readonly string[]
    /** 只编译这些 HTTP method（小写）；缺省 `get/post/put/patch/delete`。 */
    methodFilter?: readonly string[]
    /** 嵌套展开的最大深度（防 `$ref` 化的深树爆栈）；缺省 3。 */
    maxDepth?: number
}

/** 编译过程中的非致命问题（不阻断，交调用方决定是否提示）。 */
export interface DeriveWarning {
    code: 'unresolved-ref' | 'circular-ref' | 'empty-schema' | 'no-paths' | 'skipped-path'
    message: string
    /** 出错位置（路径 / ref 字符串） */
    at?: string
}
