/**
 * 契约提交时的**风险声明软提示**（不阻断，只提醒）。
 *
 * ## 要解决的问题
 *
 * `save` / `submit` / `apply` 这类端点在 derive 时**一律被压平成 `create`**（见 `derive-openapi.ts`
 * 的 `writeVerbOf`：只认 add/create/update/delete 这些词）。于是审批规则只能靠
 * `match.risk` 去区分"普通保存"与"提交/申请"——**但前提是契约声明了 `x-risk-level`**。
 *
 * 没声明时（`op.risk` 取默认 `medium`），用户配的规则一条都不命中，他会以为"规则写错了"，
 * 而真实原因是**契约少标了一行**。这类"配置在骗人"的坑要在**提交那一刻**就说出来，
 * 不要等到出事故再回头查。
 *
 * ## 口径
 *
 * - 只看**写类**（非 GET/HEAD/OPTIONS）且**没有 `x-risk-level`（或空串）**的端点；
 * - 端点"看起来像提交/申请"的判据：path / operationId / summary / `x-i18n.title` 命中
 *   `submit|apply|approv|audit|confirm|commit|publish|release|redeem|checkout|pay`；
 * - 命中就产一条中文提示（含方法 + 路径 + 建议写法），**不阻断提交**（契约是先决条件，
 *   缺声明不等于契约不能用；拦下来会让"先接进来再慢慢补"这条路完全走不通）。
 */

/** 提交/申请类端点词根（英文 + 中文标题都认）。 */
const SUBMIT_LIKE = /submit|apply|approv|audit|confirm|commi?t|publish|release|redeem|checkout|pay|提交|申请|审批|审核|发布|确认/i

const READ_METHODS = new Set(['get', 'head', 'options'])

interface OperationLike {
    operationId?: unknown
    summary?: unknown
    'x-i18n'?: { title?: unknown }
    'x-risk-level'?: unknown
}

/**
 * 扫一份 OpenAPI 文档，产出"提交/申请类端点未声明风险等级"的提示。
 *
 * @param spec 合并后的正式契约 spec（`{openapi, info, paths}`）。
 * @returns 每条 = 一句给人看的中文提示；没有命中返回 `[]`（调用方直接原样带回，不用判空）。
 */
export function submitRiskHints(spec: Record<string, unknown>): string[] {
    const paths = spec['paths']
    if (paths === null || typeof paths !== 'object' || Array.isArray(paths)) return []
    const hints: string[] = []
    for (const [path, item] of Object.entries(paths as Record<string, unknown>)) {
        if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
        for (const [method, raw] of Object.entries(item as Record<string, unknown>)) {
            if (READ_METHODS.has(method.toLowerCase())) continue
            if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
            const op = raw as OperationLike
            const declared = typeof op['x-risk-level'] === 'string' ? op['x-risk-level'].trim() : ''
            if (declared !== '') continue // 已声明：规则能命中，无需提醒
            const title = typeof op['x-i18n']?.title === 'string' ? (op['x-i18n']?.title as string) : ''
            const haystack = [path, op.operationId, op.summary, title].filter((v) => typeof v === 'string').join(' ')
            if (!SUBMIT_LIKE.test(haystack)) continue
            hints.push(
                `${method.toUpperCase()} ${path} 看起来是提交 / 申请类端点，但没声明 x-risk-level：`
                + '提交后会压平成「新建」并走默认的 create 口径（本地默认需要审核）。'
                + '想让它与普通保存区别开（比如提交必须审、保存不用），请在契约里给它加 '
                + '`x-risk-level: high`（或 medium），再配一条 match.risk 规则即可。',
            )
        }
    }
    return hints
}
