/**
 * 「这段话配不配当一条任务」——建单前的最后一道确定性闸（纯函数，零 IO）。
 *
 * ## 事故（2026-12-08 16:44 用户实录）
 * 管家在群里列了 1/2/3 三个选项，真人回「1」。续轮判据把这条**正确**地续给了管家，
 * 但管家的意图兜底链路（`index.ts#apply()` 里 `mentions.length > 0` 那条）只判了
 * 「管家回复里有没有 @」——有 @ 就 `planGoalTasks(originalText)` 拆单，
 * 于是「1」被原样拆成一条标题为 `1` 的任务，派给「任务执行专员」。
 * 员工拿到后只能回一句「缺少需求说明，无法开工」，任务永久挂在看板上。
 *
 * ## 为什么闸门只拦「确定不是任务」的文本
 * 任务标题千奇百怪（「完成 H5 官网依赖安装、构建与本地预览验证」里一个 `TASK_VERB_RE`
 * 动词都没有），用 `looksLikeTask` 做**建单前置条件**会误杀大量正经活。
 * 所以判据反过来：只拦**结构上不可能是任务**的那几类——空串、纯标点、
 * 纯选项号（`1` / `第2` / `①` / `方案三`）、纯寒暄与确认（`收到` / `好的` / `在吗` / `1`）。
 * 判不准就放行，交给管家与模型；宁可多建一条，也不能把真活吞掉。
 *
 * ⚠️ 与 `reply-continuation.ts` 的分工：那里判「要不要续给上一位发言者」，
 *    这里判「这句话能不能落成任务」。两处共用同一份选项式答复正则，避免口径漂移。
 */
import { isAcknowledgement } from './intent.ts'
import { isBareOptionAnswer } from './reply-continuation.ts'

/** 纯标点 / 符号 / 空白（「？」「……」「👍」）：没有任何可执行的语义。 */
const PUNCT_ONLY_RE = /^[\p{P}\p{S}\p{Z}\s]+$/u

/**
 * 这段文本是否**确定不是任务**（不该为它建任务、派活、占任务板）。
 *
 * 只认四类确定性信号：
 *   ① 空串 / 纯标点；
 *   ② 单字符（「改」「1」「a」——没有信息量，建出来也是空壳）；
 *   ③ 纯选项式答复（`isBareOptionAnswer`：`1`、`第2`、`①`、`1 和 2`）；
 *   ④ 纯寒暄 / 确认（`isAcknowledgement`：`收到`、`好的`、`在吗`、`ok`、`1`）。
 *
 * 命中即「不建任务」；不命中一律放行——「像不像活」由 `looksLikeTask` 在**路由**层判，
 * 不在建单层判（漏建真活的代价远大于多建一条）。
 */
export function isNonTaskDirective(text: string): boolean {
    const t = typeof text === 'string' ? text.trim() : ''
    if (t === '') return true
    if (PUNCT_ONLY_RE.test(t)) return true
    if (t.length <= 1) return true
    if (isBareOptionAnswer(t)) return true
    if (isAcknowledgement(t)) return true
    return false
}
