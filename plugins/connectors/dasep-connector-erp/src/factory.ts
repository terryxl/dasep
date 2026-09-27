import { IExternalAdapter } from "dasep-common"
import { ConnectorConfig } from "./types"
import { YonyouErpAdapter } from "./adapters/yonyou.adapter"

export function createErpAdapter(cfg: ConnectorConfig): IExternalAdapter {
  switch (cfg.vendor) {
    case "yonyou":
      return new YonyouErpAdapter(cfg)
    case "kingdee":
      
    default:
      throw new Error(`unknown erp vendor: ${cfg.vendor}`)
  }
}
