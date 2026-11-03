/**
 * 「这条消息有没有引用全域数映表单」——纯判定，无 IO。
 *
 * ## 为什么前端算
 *
 * 业务表四工具（`dasep_table_*`）与提示词里的业务表说明段**只在用户真引用了表单时
 * 才有意义**（`table` 只能取自 `<mcp>` 块的 table 属性）。而宿主侧拿不到「本轮消息」：
 * `system-prompt/assemble` 的 `AssembleContext` 只有 `{ scope, signal }`，且 assemble
 * 先于 `agent/pre-step` 触发 —— 想在宿主侧嗅探必然慢半拍（首轮必漏）。
 *
 * 提交侧（`Chat.tsx#send`）恰好持有**已编码**的最终文本（`<mcp>` / `<quote>` 块都在里面），
 * 算一次随 `sessionMeta/setFormRef` 下发，与工具面/提示面共用一份镜像。
 *
 * ## 认哪些形态（与 `formRef.ts` / `quoteCodec.ts` 的编码一一对应）
 *
 *  - `<mcp from="external" src="全域数映·凭证管理" table="yonyou-prod.voucher" …>`
 *    —— `#表单名` 选中 / 左树「引用提问」；
 *  - `<quote … data='{"system":"…","form":"voucher","ids":[…]}' …>`
 *    —— 引用一条业务表记录（`data` 里同时有 `system` + `form`）。
 *
 * 刻意**不**按正文里的 `#表单名` 文本判：`#` 未被登记时原样保留（用户可能真在打井号），
 * 那种情况本来就没有 `<mcp>` 块，模型也拿不到 table —— 不算引用。
 */

import { getDefaultLogger, sanitizeValue } from '@dasep-ai/common'

const log = getDefaultLogger('dasep-ui.form-ref-detect')

/** `<mcp … table="…" …>` 块（属性顺序无关，必须真带 table）。 */
const MCP_WITH_TABLE = /<mcp\b[^>]*\btable\s*=\s*"[^"]+"/i

/** `<quote … data='{…"form":…}' …>` 块：data 里同时有 system 与 form 才算业务行引用。 */
function hasBusinessQuote(text: string): boolean {
  const re = /<quote\b[^>]*>/gi
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    const tag = m[0]
    // data 属性可能是单引号/双引号定界，里面是转义过的 JSON 串。
    const data = /data\s*=\s*(["'])([\s\S]*?)\1/i.exec(tag)
    if (data === null) continue
    const raw = data[2]
    if (!/\bform\b/i.test(raw) || !/\bsystem\b/i.test(raw)) continue
    return true
  }
  return false
}

/**
 * 本轮消息是否引用了全域数映表单（决定是否注入业务表工具与说明段）。
 * @param text 即将提交的完整文本（含已编码的 `<mcp>` / `<quote>` 块）
 */
export function hasFormReference(text: string): boolean {
  if (typeof text !== 'string' || text === '') return false
  const result = MCP_WITH_TABLE.test(text) || hasBusinessQuote(text)
  log.debug('消息表单引用检测', {
    op: 'detect',
    where: 'lib/formRefDetect.ts#hasFormReference',
    fields: { result, text: sanitizeValue(text) },
  })
  return result
}
