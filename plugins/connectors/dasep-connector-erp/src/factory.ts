import { IExternalAdapter } from "dasep-common"
import type { ConnectorConfig } from "./types.ts"
import { YonyouErpAdapter } from "./adapters/yonyou.adapter.ts"

export function createErpAdapter(cfg: ConnectorConfig): IExternalAdapter {
  switch (cfg.vendor) {
    case "yonyou":
      return new YonyouErpAdapter(cfg)
    case "kingdee":
      
    default:
      throw new Error(`unknown erp vendor: ${cfg.vendor}`)
  }
}
