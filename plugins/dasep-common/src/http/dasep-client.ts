export interface DasepClientOption {
    baseUrl: string
    serviceToken: string
    requestTimeout: number
  }
  
  export class SaasHttpClient {
    public readonly baseUrl: string
    public readonly serviceToken: string
    public readonly requestTimeout: number
  
    constructor(opt: DasepClientOption) {
      this.baseUrl = opt.baseUrl
      this.serviceToken = opt.serviceToken
      this.requestTimeout = opt.requestTimeout
    }
  
    // 这里实现你的post/get业务方法
    // public async post(path:string, payload:unknown){ ... }
  
    private static _globalInstance: SaasHttpClient | undefined
  
    /** 设置全局实例，由 dasep‑settings 插件调用 */
    public static setGlobal(inst: SaasHttpClient | undefined) {
      SaasHttpClient._globalInstance = inst
    }
  
    /** 业务插件获取全局http客户端 */
    public static getGlobal(): SaasHttpClient | undefined {
      return SaasHttpClient._globalInstance
    }
  }
  