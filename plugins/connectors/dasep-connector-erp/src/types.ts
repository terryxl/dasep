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

/** ERP统一领域模型‑销售订单样例 */
export interface ErpSalesOrder {
  orderCode: string
  customerName: string
  totalAmount: number
  status: string
  createTime: Date
}

export interface IErpConnectorService {
  getAdapter(): IExternalAdapter
}
