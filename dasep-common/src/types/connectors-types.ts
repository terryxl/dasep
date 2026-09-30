/**
 * 外部系统适配器基础接口，所有connector适配器实现该接口
 */
export interface IExternalAdapter {
    /** 标识厂商，例如 yonyou / kingdee */
    readonly vendor: string
    /** 适配器初始化，建立连接、获取token、连通性检测 */
    start(): Promise<void>
    /** 销毁资源，关闭http会话、清空token缓存 */
    stop(): Promise<void>
    /**
     * 通用调用入口
     * @param action 动作名称，例如 querySalesOrder、createPurchaseApply
     * @param params 请求入参
     */
    invoke(action: string, params: Record<string, unknown>): Promise<unknown>
  }
  
  /** 适配器错误封装，连接器统一抛出异常 */
  export class ConnectorError extends Error {
    public readonly vendor: string
    public readonly action: string
    public readonly code: string

    constructor(
      vendor: string,
      action: string,
      code: string,
      message: string
    ) {
      super(message)
      this.vendor = vendor
      this.action = action
      this.code = code
      this.name = "ConnectorError"
    }
  }

/**
 * 动态字段映射规则
 * simple简单映射，不支持脚本；复杂逻辑使用代码适配器
 */
export interface FieldMapRule {
    sourcePath: string // json路径例如 $.data.order_no
    targetField: string
    enumMap?: Record<string, string | number>
  }
  
  /**
   * http鉴权类型 通用动态连接器
   */
  export type GenericAuthType = "none" | "bearer" | "basic" | "fixed_header"
  
  export interface GenericAuthConfig {
    type: GenericAuthType
    token?: string
    username?: string
    password?: string
    headerName?: string
    headerValue?: string
  }
  
  /**
   * 单个动态通用连接器实例配置，保存在globalOverrideConfig.genericConnectors[]
   */
  export interface GenericConnectorItem {
    connectorId: string       // UI生成唯一ID
    name: string              // 显示名称
    enable: boolean
    baseUrl: string
    auth: GenericAuthConfig
    timeout: number
    retry: number
    actions: Record<string, {
      method: "GET"|"POST"|"PUT"
      path: string
      reqMapping?: FieldMapRule[]   //入参映射规则
      respMapping?: FieldMapRule[]  //返回报文映射规则
    }>
  }
  
  /**
   * 通用连接器管理器服务接口，cordis对外暴露服务
   */
  export interface IGenericConnectorManager {
    /** 获取全部动态连接器配置 */
    listConnectors(): Promise<GenericConnectorItem[]>
    /** 获取单个连接器配置 */
    getConnector(connectorId:string): Promise<GenericConnectorItem|undefined>
    /** 执行动作调用 */
    invoke(connectorId:string, action:string, params:Record<string,unknown>): Promise<unknown>
  }
  
  