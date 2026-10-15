/**
 * dasep-logging —— DSH 进程内的「dasep 日志体系」装配插件。
 *
 * ## 为什么需要它
 *
 * dasep 有**四个**长期运行的 JS 进程/realm：
 *  1. `dasep-host`（host/bin/start-host.ts）—— 已在启动处 `initDefaultLogger(hostLogger)`；
 *  2. `dev-all`（scripts/dev-all.js）—— 已绑定；
 *  3. **DSH 托管进程**（`pnpm dsh`，承载 dasep-frontend / dasep-tools / dasep-models 等）—— **此前没人绑**；
 *  4. **前端 WebView**（React，浏览器 realm）—— 没有 fs、没有 ctx，只能经 RPC 落盘。
 *
 * 缺 (3) 的后果：DSH 进程里任何走 `getDefaultLogger(...)` 的 dasep 代码（工具控制器、
 * 各桥）都退化成 console 兜底（`default.ts` 只在未绑定时告警一次），**不写文件**
 * —— dev 下靠 dev-all 的 consoleMirror 侥幸进了 app.log，生产直接丢。
 *
 * 本插件补上这一步：建 `FileLogStore`（落 `~/.dasep/logs/<日期>/app.log`，与 host 进程
 * 同一目录、行内 `[pid=N]` 归因）+ `initDefaultLogger`，让 (3) 里所有 dasep 代码、
 * 以及 (4) 经 `dasep/log/write` 送来的前端日志，都落到同一份日志文件。
 *
 * ## 为什么同步绑定、异步补配置
 *
 * `loadLogConfig`（读 app.json 的 logging 节点）是异步的；而后续插件（dasep-tools 等）
 * 在 `apply` 期会 `getDefaultLogger(scope)` 并**缓存**结果（`child()` 生成新实例）。
 * 若这里异步等待再绑定，先跑的插件就缓存住了 console 兜底 → 永远不落盘。
 * 所以：**先同步**用 `DEFAULT_LOG_CONFIG` 建 store 并立即绑定，**再异步**读 app.json
 * 用 `store.setConfig()` 热更（`FileLogStore` 支持热更，无需重建句柄）。
 *
 * 依赖：`dasep-common`（**包名**，直接依赖，exports → dist）+ `dasep-storage/dist/*`
 * （**必须相对**：dasep-storage 不是 dasep-desktop 的直接依赖，pnpm 严格 node_modules
 * 下用包名会 MODULE_NOT_FOUND）。两者都可被 DSH loader 以 file:// 直接加载。不 import
 * 任何 `@deepseek-ai/*` 运行时包。
 *
 * 挂载：见 dasep-desktop/host/dasep-frontend.patch.yml 的 `dasep-logging` 行，
 * 位置在 `dasep-tools` 之前（保证绑定早于其它桥的 logger 缓存）。
 */

import { createLogger, getLogRoot, initDefaultLogger, logCatch } from 'dasep-common'
import { createFileLogStore, loadLogConfig } from '../../dasep-storage/dist/log/factory.js'
import { createConfigService } from '../../dasep-storage/dist/config/factory.js'

export const name = 'dasep-logging'

/** 日志定位（LogWhere 同款：仓库相对路径 + 方法名），各处按 `{ ...WHERE, fn }` 细化。 */
const WHERE = { file: 'dasep-desktop/host/dasep-logging.ts', fn: 'apply' }

export interface Config {
  /** DASEP 配置目录（dev=仓库 config / prod=~/.dasep/config）；缺省读 DASEP_CONFIG_DIR env。 */
  configDir?: string
  /** 日志根目录覆盖（测试 / 多 Profile 用）；缺省 `getLogRoot()`。 */
  logRoot?: string
}

export function apply(ctx: unknown, config: Config = {}): void {
  const configDir =
    config.configDir ?? (typeof process.env.DASEP_CONFIG_DIR === 'string' ? process.env.DASEP_CONFIG_DIR : undefined)
  const logRoot = config.logRoot ?? getLogRoot()

  // 1) 同步建 store + 绑定默认 logger（顺序关键，见文件头注释）
  const store = createFileLogStore(logRoot ? { logRoot } : {})
  const logger = createLogger(store, 'dasep-dsh')
  initDefaultLogger(logger)

  logger.info(
    `[dasep-logging] DSH 进程日志已绑定：${logRoot}（scope=dasep-dsh，pid=${process.pid}，configDir=${configDir ?? '未指定（回落默认）'}）`,
  )

  // 2) 异步读 app.json 的 logging 覆盖（读不到就沿用 DEFAULT_LOG_CONFIG，不抛、不阻断）
  void (async () => {
    try {
      const cs = createConfigService(configDir ? { configDir } : {})
      const cfg = await loadLogConfig(cs)
      store.setConfig(cfg)
      logger.info(
        `[dasep-logging] 日志配置已应用（level=${cfg.level} enabled=${cfg.enabled} maxFileSizeMb=${cfg.maxFileSizeMb} retentionDays=${cfg.retentionDays}）`,
      )
    } catch (error) {
      // 沿用默认配置不阻断启动，但必须留下完整现场：error 级 + 调用栈 + 配置目录
      // （此前只有 message，排查「为什么我的 level 没生效」时无从下手）。
      logCatch(logger, { ...WHERE, fn: 'apply.loadLogConfig' }, error, {
        configDir: configDir ?? '未指定（回落默认）',
        logRoot,
      })
    }
  })()

  // 3) context 销毁时关句柄（cordis effect；无该能力时跳过）
  const withEffect = ctx as { effect?: (fn: () => () => void, label?: string) => void }
  withEffect.effect?.(
    () => () => {
      void store.dispose()
    },
    'dasep-logging: flush + dispose log store',
  )
}
