import { Context } from "cordis"
import { IDasepFacade, ITelemetryEvent, IExternalAdapter, ConnectorError } from "dasep-common"
import type { ConnectorConfig, IErpConnectorService } from "./types.ts"
import { createErpAdapter } from "./factory.ts"

declare module "cordis" {
  interface Services {
    dasepFacade: IDasepFacade | undefined
    erpConnector: IErpConnectorService | undefined
  }
}

export const name = "dasep-connector-erp"

export interface Config extends ConnectorConfig {}

export function apply(ctx: Context, cfg: Config) {
  let adapter: IExternalAdapter | undefined

  const service: IErpConnectorService = {
    getAdapter() {
      if (!adapter) throw new Error("erp adapter not initialized")
      return adapter
    }
  }

  ctx.on("start", async () => {
    if (!cfg.enable) {
      ctx.logger.info("dasep-connector-erp enable=false，跳过初始化")
      return
    }
    try {
      adapter = createErpAdapter(cfg)
      await adapter.start()
      ctx.provide("erpConnector", service)
      ctx.logger.info(`ERP连接器启动成功, vendor:${cfg.vendor}`)
    } catch (e) {
      ctx.logger.error("ERP连接器启动失败", e)
      // 启动异常不阻塞整个cordis进程，插件内部异常
    }
  })

  ctx.on("stop", async () => {
    if (adapter) {
      try {
        await adapter.stop()
      } catch (e) {
        ctx.logger.error("ERP连接器stop异常", e)
      }
      adapter = undefined
    }
  })
}