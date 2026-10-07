/**
 * SaaS 控制面端点路径（协议常量）。
 *
 * 口径见 docs/dasep/SAAS-API.zh.md（⚠️ **该文档当前为空**，以下路径是占位约定，
 * 接入前必须与云端实际路由核对）。
 *
 * 放这里而不是各插件自带，因为端点是**跨插件的协议事实**：
 * `dasep-remote-client` 建长连/轮询、`dasep-installation` 报安装状态，各自发各自的
 * 请求但说的是同一个云端 API。
 * 路径散落在各插件里，改一次版本号要翻 N 个文件，且极易漏改。
 *
 * **传输不归这里管**：发请求用 `DasepHttpClient.get()`（`../http/dasep-client.ts`），
 * 本文件只提供路径，不引入任何 IO。
 */

/** 全部端点的路径前缀。改 API 大版本只改这一处。 */
export const API_PREFIX = '/api/v1' as const

/**
 * SaaS API 基址**兜底常量**（仅当 config/app.json 的 `saas.baseUrl` 缺失/不可读时使用）。
 * 运行时应经 dasep-core 的 resolveSaasBaseUrl(configDir) 解析（读 app.json saas.baseUrl），
 * 不要直接依赖本常量（dev 下 app.json 配 127.0.0.1:8787 本地模拟 SaaS）。
 */
export const SAAS_API_BASE = 'https://api.dasep.app' as const

/** 拼接完整路径：`endpointPath(API_PREFIX, 'health')` → `/api/v1/health` */
export function endpointPath(...segments: readonly string[]): string {
    return [API_PREFIX, ...segments.map(s => (s.startsWith('/') ? s.slice(1) : s))].join('/')
}

/** 存活探测。`DasepHttpClient.health()` 已内置对 `/health` 的探测。 */
export const PATH_HEALTH = endpointPath('health')

/** 登录：账号密码换 token + 身份 + MAC 密钥。**免 MAC**（见 request-mac.ts 的 EXEMPT_API_PARTS）。 */
export const PATH_LOGIN = endpointPath('auth', 'login')

/** 刷新：refresh_token 换新 token（access_token 过期后调用）。**免 MAC**——刷新时旧凭据可能已过期/轮换，refresh_token 是唯一凭据，与 login 同级。 */
export const PATH_REFRESH = endpointPath('auth', 'refresh')

/** 登录：用服务令牌换本租户 DEK。**取 DEK 必须凭租户身份，不是"给这个人发一把密钥"。 */
export const PATH_TENANT_DEK = endpointPath('tenant', 'dek')

/** 三类模型配置包（LLM / embedding / rerank，Key 为密文）。 */
export const PATH_MODEL_CONFIG = endpointPath('models', 'config')

/** 模型路由需要的其余面（预留，当前无消费方）。 */
export const PATH_ENTITLEMENT = endpointPath('entitlement')

/** 对话链路遥测上报（会话结束整包 POST；无对话正文，见 dtos/telemetry.dto.ts）。
 *  **免 MAC 签名**（低安全级别，见 http/request-mac.ts 的 EXEMPT_API_PARTS）。 */
export const PATH_TELEMETRY_CONVERSATION = endpointPath('telemetry', 'conversation')

/** 运行时错误上报（客户端全量 Error 上云，供远程诊断；POST 单条）。
 *  **免 MAC 签名**——诊断数据，安全级别低（见 http/request-mac.ts 的 EXEMPT_API_PARTS）。 */
export const PATH_LOG_ERRORS = endpointPath('logs', 'errors')

/** 日志日期目录压缩包上传（按日期归档 ~/.dasep/logs/<dateKey> 为 zip 后 POST，body=zip 二进制）。
 *  **免 MAC 签名**——诊断归档数据，安全级别低；上传实现见 dasep-core/logs/upload.ts。 */
export const PATH_LOG_BUNDLE_UPLOAD = endpointPath('logs', 'bundles', 'upload')

/** 商户全局配置（GET，host 启动时拉取一次放入内存，管控客户端开关如错误日志上传）。
 *  **免 MAC 签名**——公共控制面配置，不含密钥；拉取实现见 dasep-core/config/merchant-config.ts。 */
export const PATH_MERCHANT_GLOBAL_CONFIG = endpointPath('merchant', 'config')

/** 当前用户授权资产清单（skill / connector / prompt / agent-pack）。
 *  **须 MAC 加密**（路径不含 /vector/、/telemetry/ 免签段，DasepHttpClient 自动签名）。 */
export const PATH_AUTHORIZED_ASSETS = endpointPath('authorization', 'assets')

/** 当前用户全部系统级权限清单（维护私人/企业知识库等）。
 *  **须 MAC 加密**（路径不含免签段）。**后续权限一律并入此 API**（结构不变，枚举加码）。 */
export const PATH_USER_PERMISSIONS = endpointPath('permissions')

/** WebSocket 连接信息（`GetWsEndpointResponseDto`：wsUrl + 连接 token）。
 *  **须 MAC 加密**（路径不含免签段）——连接信息属敏感配置，与模型获取同级。
 *  客户端先经此加密 API 换取连接信息，再用 `wsUrl` 建 `wss://` 长连接（握手带 token）。 */
export const PATH_WS_ENDPOINT = endpointPath('ws', 'endpoint')

// ---------- 向量检索面（云端后端） ----------

/**
 * 云端向量检索面。
 *
 * 云端能返回关键词召回与融合结果（后端自由度更大），而本地两个后端都不能——
 * 差异由 `VectorStoreCapabilities.keywordRecall` 声明，不靠猜。
 */
export const PATH_VECTOR = {
    /** 探活 */
    health: endpointPath('vector', 'health'),
    /** 建集合（含维度） */
    create: (collection: string) => endpointPath('vector', 'collections', collection),
    /** 列出集合 */
    collections: endpointPath('vector', 'collections'),
    /** 批量写入 */
    upsert: (collection: string) => endpointPath('vector', 'collections', collection, 'points'),
    /** 检索 */
    search: (collection: string) => endpointPath('vector', 'collections', collection, 'search'),
    /** 删除 */
    delete: (collection: string) => endpointPath('vector', 'collections', collection, 'points', 'delete'),
    /** 取回原始记录 */
    get: (collection: string) => endpointPath('vector', 'collections', collection, 'points', 'get'),
    /** 条数 */
    count: (collection: string) => endpointPath('vector', 'collections', collection, 'points', 'count'),
} as const

