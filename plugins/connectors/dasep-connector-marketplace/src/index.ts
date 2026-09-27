import { Context } from "cordis"
import "dasep-common"

export const name = "dasep-connector-marketplace"

export function apply(ctx: Context, cfg: any) {
  // TODO: 插件骨架已创建，具体能力待实现。
  // 功能清单见本插件 README.md 与 plugins/README.md 对应条目。
  ctx.on("start", async () => {
    ctx.logger.info(name + " 骨架已加载（未实现）")
  })
}
