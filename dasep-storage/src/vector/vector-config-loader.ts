/**
 * 向量配置加载（dasep-storage / vector）。
 *
 * ## 为什么单独一个文件
 *
 * 本模块是 `app.json` 的 `vector` 段**唯一**的读取点。
 *
 * 之前 `qdrant-vector-store.ts` 与 `sqlite-vector-store.ts` 各抄了一份
 * `readVectorDefaultLimit()`，在构造函数里 `readFileSync(join(resolveConfigDir(),'app.json'))`。
 * 三个问题叠在一起：
 *
 *   1. **同一份逻辑两处实现**——改默认值要改两个文件，漏一处就出现「两个后端默认条数不一样」；
 *   2. **绕过配置层**——`resolveConfigDir()` 只是拼目录，没有 config 层的合并、
 *      容错与「首次落盘」语义；配置层将来加校验/迁移，这两处不会跟着走；
 *   3. **构造函数里做同步文件 IO**——store 变成「构造即依赖磁盘状态」，
 *      单测要造 store 就得先准备一个真实 app.json。
 *
 * 现在统一走 {@link IConfigService}：与 `logging` 一节完全同构
 * （对照 `log/factory.ts` 的 `loadLogConfig`）。
 *
 * ## 只给本地用
 *
 * 这一节描述的是**本地**向量后端（qdrant / sqlite）。
 * 云端不读它——云端连的是 SaaS 接口，地址与令牌来自登录态与 SaaS 单例，
 * 不是本地配置文件（见 `factory.ts` 的 `VectorStoreFactory.createCloud`）。
 */

import {
    DEFAULT_VECTOR_CONFIG,
    normalizeVectorConfig,
    type ConfigValue,
    type IConfigService,
    type VectorStoreConfigValue,
} from '@dasep-ai/common'

/**
 * 从 `app.json` 的 `vector` 节点构造生效配置。
 *
 * 入参刻意是 {@link IConfigService}（只读）而不是可写的 `IAppConfigStore`：
 * 与 `loadLogConfig` 同理，不把 app.json 的写能力递给存储工厂。
 *
 * 读不到 / 字段非法 / 整个 `vector` 段缺失时回落 {@link DEFAULT_VECTOR_CONFIG}，
 * **不抛错**——配置坏掉不该阻止应用启动。
 */
export async function loadVectorConfig(configService: IConfigService): Promise<VectorStoreConfigValue> {
    try {
        const app = await configService.readGlobal<{ vector?: ConfigValue }>()
        return normalizeVectorConfig(app?.vector)
    } catch {
        return { ...DEFAULT_VECTOR_CONFIG }
    }
}
