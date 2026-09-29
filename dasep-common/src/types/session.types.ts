/**
 * 登录态：**商户 / 部门 / 用户的唯一来源**。
 *
 * ## 为什么要「统一存一处」
 *
 * 这三个 id 曾经散落在各处：HTTP 客户端自己存一份、向量 store 构造时各存一份、
 * 插件里再抄一份。散了就有三种坏处：
 *  1. **可能不一致**——登出/换账号后，旧 store 还拿着上个账号的商户 id 继续读写；
 *  2. **要到处传**——每个构造点都要人肉填一遍，漏填就报错或串号；
 *  3. **无处校验**——登录时校验过一次，之后谁改都没人管。
 *
 * 所以定成：**登录成功后写进这里一次**，之后所有需要租户/用户身份的地方
 * （HTTP 客户端、向量 store、审计日志、状态面）都从这里读，不再各自持有副本。
 * 要换身份 = 重新登录 = 换掉这一份，不存在「改某个 store 的字段」这种旁路。
 *
 * ## 单机版没有登录态
 *
 * 桌面单机版（不接入 SaaS）**没有商户也没有部门**，只有这台机器上的个人用户。
 * 此时 `getSession()` 返回 `undefined`，本地向量库按
 * {@link LOCAL_PARTITION} 这个固定分区落库（见下），不需要租户概念。
 *
 * ⚠️ 但**云端那一路必须有登录态**——没有身份就没法向 SaaS 声明「我是谁」，
 * 所以 {@link IDasepVectors} 的云端侧在无登录态时是未开通的空实现。
 */

/**
 * 数据的**归属范围**：商户 + 部门。
 *
 * ⚠️ **这不是 filter 字段，而是存储的隔离键。**
 * 若做成 {@link VectorFilter} 里的普通字段，任何一处漏传 filter 就会静默返回
 * 跨商户的数据且不报错——那是最严重的一类 bug。隔离键必须由实现从登录态注入，
 * 调用方**没有机会**指定。
 *
 * `departmentId` 必填，不给「空部门」开后门：「商户级共享知识库」是一种真实的
 * 组织形态，但它应该是**云端的一个显式部门记录**，不是本地写个空串。
 */
export interface VectorScope {
    /** 商户 id。空串视为非法 */
    merchantId: string
    /** 部门 id。空串视为非法 */
    departmentId: string
}

/**
 * 一次调用的身份。三个**全部必填**。
 *
 * `userId` 不允许空串糊弄：服务级调用也要给一个可追溯的 id（如 `svc:model-sync`），
 * 否则请求摘要里的用户维度失效，同一令牌下无法区分是谁调的。
 */
export interface RequestIdentity extends VectorScope {
    /** 发起人 / 服务账号 id。参与请求摘要，便于审计与追溯 */
    userId: string
}

/**
 * 登录后拿到的个人信息 + 身份。**整个进程共享这一份**。
 *
 * ⚠️ **令牌不在这一层。** access_token 归 {@link IMemorySecretStore}（仅内存），
 * refresh_token 归 OS 钥匙串——token 是运行期凭据，不进登录态副本。
 * 这里只放**身份**与**展示用基础信息**；HTTP 客户端的 Bearer 令牌由宿主从
 * 登录响应取出，经内存机密存储注入，不经过本结构。
 */
export interface LoginSession {
    /** 商户（租户）id */
    merchantId: string
    /** 部门 id */
    departmentId: string
    /** 登录用户 id */
    userId: string
    /** 请求摘要密钥（32 字节 hex）。不接摘要的部署可空 */
    requestMacKey?: string
    /** 登录时刻（ms），用于状态面显示与过期判断 */
    loggedInAt?: number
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
 * 单机版的本地分区。
 *
 * 没有登录态就没有商户/部门，但本地库仍然需要一个分区键，
 * 否则所有单机用户共用同一个命名空间。固定成常量并明确标注
 * 「这是单机个人库」比编一个假的商户 id 诚实——后者会和真登录后的分区混淆。
 */
export const LOCAL_PARTITION: VectorScope = { merchantId: 'local', departmentId: 'personal' }

/**
 * 单机版的**调用身份**：分区 + 一个固定的本地用户 id。
 *
 * 用途：本地后端（如用户自建的 Qdrant）发起请求时用。那些服务不认 dasep 的
 * 令牌体系，也不该被 SaaS 登录态卡住——**单机版没人登录，本地库照样要能用**。
 *
 * 与 {@link LOCAL_PARTITION} 的关系：它是「数据落在哪个分区」，
 * 本常量是「谁发起的请求」，多一个 `userId` 是因为请求摘要与审计要追溯到人。
 */
export const LOCAL_IDENTITY: RequestIdentity = { ...LOCAL_PARTITION, userId: 'local' }

/** scope 校验。返回 null 表示合法，否则返回原因。 */
export function validateScope(scope: VectorScope | undefined): string | null {
    if (!scope) return '缺少归属（需含 merchantId 与 departmentId）'
    if (!scope.merchantId?.trim()) return 'merchantId 不能为空'
    if (!scope.departmentId?.trim()) return 'departmentId 不能为空'
    return null
}

/** 身份校验。返回 null 表示合法，否则返回原因。 */
export function validateIdentity(id: RequestIdentity | undefined): string | null {
    const bad = validateScope(id)
    if (bad) return bad
    if (!id!.userId?.trim()) return 'userId 不能为空'
    return null
}

/** 从登录态取出调用身份。拷贝一份，调用方改不动原对象。 */
export function identityOf(session: LoginSession | undefined): RequestIdentity | undefined {
    if (!session) return undefined
    return { merchantId: session.merchantId, departmentId: session.departmentId, userId: session.userId }
}

/**
 * 从登录态取出**存储归属**。
 *
 * 没有登录态（单机版）时给 {@link LOCAL_PARTITION}——本地个人库仍要分区，
 * 只是分区名是固定的「单机个人」。
 */
export function scopeOf(session: LoginSession | undefined): VectorScope {
    if (!session) return { ...LOCAL_PARTITION }
    return { merchantId: session.merchantId, departmentId: session.departmentId }
}
