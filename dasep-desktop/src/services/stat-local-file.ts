/**
 * 桌面版本地方法 `fs/statLocalFile` 的契约（类型 + 方法 key）。
 *
 * 为什么放 `src/services/` 而不是 `data/`：
 * - 浏览器构建（vite/rollup）的解析根是 `src/`，`data/` 在根之外；
 * - 本模块含**运行时常量** `DASEP_LOCAL_METHOD_STAT_LOCAL_FILE`，会被 `src/services/client.ts`
 *   实际打包进浏览器 bundle —— 放 `data/` 会导致 rollup "Could not resolve ../../data/…" 构建失败；
 * - `data/table-query.ts` 之所以能放 `data/`，是因为 `src/` 侧只对它做 **type-only** import（构建期被擦除）；
 *   这里需要运行时值，所以必须落进 `src/`。
 *
 * host（Node）侧 `host/dasep-tools.ts` 同样 import 本模块（host 可 import src，见
 * `dasep-tool-intent-guard.ts` import `../src/lib/tool-intent.ts` 的先例），
 * 保证前后端用同一个方法 key 与类型。本能力只属于 dasep-desktop，不进 dasep-common 契约。
 */

/** 本地方法 key（信封 method 剥掉 channel 前缀后的裸名，`LOCAL_METHODS` 键）。 */
export const DASEP_LOCAL_METHOD_STAT_LOCAL_FILE = 'fs/statLocalFile'

/** fs/statLocalFile 请求参数（信封 payload.args）。 */
export interface StatLocalFileArgs {
  /** 宿主绝对路径。 */
  path: string
}

/** fs/statLocalFile 结果（**不抛**；`ok:false` 时 `error` 带原因，`exists` 一律 false）。 */
export interface StatLocalFileResult {
  /** stat 是否成功（路径存在且可 stat）。 */
  ok: boolean
  /** 回显路径。 */
  path: string
  /** 是否存在且是**文件**（目录 / 不存在 / stat 失败 → false）。 */
  exists: boolean
  /** 字节数（stat 成功时给出）。 */
  size: number
  /** 文件修改时间（epoch ms，stat 成功时给出）。 */
  mtimeMs: number
  /** 失败原因（`ok` 为假时给出）。 */
  error?: string
}
