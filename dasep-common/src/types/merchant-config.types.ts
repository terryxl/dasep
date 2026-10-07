/**
 * 商户全局配置契约（dasep-common / types）。
 *
 * 云端下发的**商户级全局配置**（跨所有客户端生效，host 启动时拉取一次放入内存，
 * 见 dasep-core/config/merchant-config.ts）。当前只管控一个开关：
 * 客户端错误日志是否上传（errorUploadEnabled，**默认上传 true**）；
 * 字段按需扩展（如功能开关、额度提示等），透传原样。
 */

export interface MerchantGlobalConfig {
    /**
     * 客户端错误日志是否上传（控制 dasep-core ErrorReporter 的批量上报；
     * 上传接口见 constants/api-paths.ts 的 PATH_LOG_ERRORS）。
     * 缺省 / 未拉取 / 拉取失败 → 视为 true（默认上传）。
     */
    errorUploadEnabled: boolean
    /** 未来商户级全局配置字段（透传，勿依赖未知 key 的语义）。 */
    [key: string]: unknown
}
