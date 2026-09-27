import { IExternalAdapter } from "dasep-common"
import { ConnectorConfig } from "./types"

export function createErpAdapter(cfg: ConnectorConfig): IExternalAdapter {
  switch (cfg.vendor) {
    case "yonyou":
        
    default:
      throw new Error(`unknown erp vendor: ${cfg.vendor}`)
  }
}
