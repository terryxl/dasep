/**
 * 登录报文（账号密码换 token）。
 *
 * 口径见 docs/dasep/SAAS-API.zh.md（⚠️ 该文档当前为空，本 DTO 是占位约定，
 * 接入前必须与云端实际路由核对）。
 *
 * **密码传输**：走 HTTPS（TLS 加密通道），`password` 字段**明文上行**、客户端零加密。
 * 云端负责把密码存成**不可逆的加盐哈希**（bcrypt/argon2），登录时比对哈希、不存明文——
 * 客户端不传任何哈希/加密串，那个做法会造出「可重放凭据」，反而不如明文 + TLS + 云端哈希。
 * 账号密码只在登录请求体上行一次，换回 token 后即被丢弃（不落内存、不落盘）。
 *
 * **登录接口免 MAC**（`http/request-mac.ts` 的 `EXEMPT_API_PARTS` 含 `/auth/login`）：
 * 登录时还没有 token / MAC 密钥 / 身份，无从签名，也无可防重放的动作。
 */
export interface LoginRequestDto {
    /** 登录账号（桌面版用户） */
    username: string
    /** 登录密码（仅登录请求体上行，客户端不存储、不加密） */
    password: string
}

/**
 * 登录响应：身份 + 基础信息 + 两类凭据 + 请求摘要密钥。
 *
 * 凭据落位（见 docs/dasep/crypto.zh.md §6）：
 *   - {@link token}（== access_token，即旧称 serviceToken）→ 内存机密存储（短生命周期）
 *   - {@link refreshToken} → OS 钥匙串（唯一需要 at-rest 保护的凭据）
 *   - {@link requestMacKey} → HTTP 客户端内存，只算请求签名、永不上行
 */
export interface LoginResponseDto {
    /** 访问令牌（access_token，Bearer）。登录后长期有效，存内存机密存储，不落盘 */
    token: string
    /** 刷新令牌。access_token 过期后用它在钥匙串里换新 token（刷新链路见 CHECKLIST） */
    refreshToken: string
    /**
     * 请求摘要共享密钥（64 位 hex / 32 字节），与 token 不同的那把。
     * 为空串 / 缺失表示部署不启用请求摘要（本地单机），接云端则必须有。
     */
    requestMacKey?: string
    /** 商户（租户）id */
    merchantId: string
    /** 部门 id */
    departmentId: string
    /** 登录用户 id */
    userId: string
    // ---------- 基础信息（UI 展示 / 审计，随登录态携带） ----------
    /** 姓名 */
    name?: string
    /** 部门名称 */
    departmentName?: string
    /** 公司名称 */
    companyName?: string
    /** 员工编号 */
    employeeNo?: string
}

/**
 * 刷新响应：用 refresh_token 换新 token（access_token 过期后调用，见 `PATH_REFRESH`）。
 *
 * 与 {@link LoginResponseDto} 不同，刷新**不重复下发身份**（身份沿用现有登录态），
 * 只换凭据；云端可顺带轮换 refresh_token / requestMacKey（不返回则沿用旧的）。
 */
export interface RefreshResponseDto {
    /** 新访问令牌（access_token，Bearer）。存内存机密存储 */
    token: string
    /** 新刷新令牌。云端轮换时返回；不返回则沿用现有 refresh_token */
    refreshToken?: string
    /** 新请求摘要密钥。云端轮换时返回；不返回则沿用现有 MAC key */
    requestMacKey?: string
}
