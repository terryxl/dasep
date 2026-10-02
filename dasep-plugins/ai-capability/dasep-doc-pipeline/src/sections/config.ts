/**
 * dasep-doc-pipeline 通用契约：配置项（§3.1.1：契约独立于装配入口）。
 */

/**
 * cordis 静态配置（兜底默认；**主配置源是 app.json 的 `docPipeline` 段**，经
 * `loadConfig` 读取覆盖）。字段为不透明对象——具体结构由 `DocPipelineAppConfig`
 * （`dasep-common` 契约）定义，此处仅作 cordis.yml 声明的 TS 对映。
 */
export interface DocPipelineConfig {
    parser?: object
    chunker?: object
    personal?: object
    tenant?: object
}
