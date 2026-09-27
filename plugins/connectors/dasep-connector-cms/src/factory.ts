import { IExternalAdapter } from "dasep-common"
import type { ConnectorConfig } from "./types.ts"

export function createErpAdapter(cfg: ConnectorConfig): IExternalAdapter {
  switch (cfg.vendor) {
    case "yonyou":
        
    default:
      throw new Error(`unknown erp vendor: ${cfg.vendor}`)
  }
}
