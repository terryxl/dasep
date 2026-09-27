import { IExternalAdapter, ConnectorError } from "dasep-common"
import type { ConnectorConfig } from "../types.ts"

export class YonyouErpAdapter implements IExternalAdapter {
  readonly vendor = "yonyou"
  private cfg: ConnectorConfig

  constructor(cfg: ConnectorConfig) {
    this.cfg = cfg
  }

  async start(): Promise<void> {
    // TODO: 获取token、连通性检测
  }

  async stop(): Promise<void> {
    // TODO: 销毁http资源、清空token缓存
  }

  async invoke(action: string, params: Record<string, unknown>): Promise<unknown> {
    switch (action) {
      case "querySalesOrder":
        // TODO 实现调用用友接口+报文映射
        break
      default:
        throw new ConnectorError(this.vendor, action, "ACTION_NOT_SUPPORT", `不支持动作${action}`)
    }
    return {}
  }
}
