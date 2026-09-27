import { IExternalAdapter } from "dasep-common"

/** ERP插件配置结构，对应cordis.yml */
export interface ConnectorConfig {
  vendor: "yonyou" | "kingdee"
  enable: boolean
  endpoint: string
  appKey: string
  appSecret: string
  timeout: number
}

export interface IErpConnectorService {
  getAdapter(): IExternalAdapter
}
