/**
 * 进程内「本轮是否引用了全域数映表单」共享 store。
 *
 * ## 为什么需要它（2026-10-17 用户口径）
 *
 * 业务表四工具（`dasep_table_list` / `dasep_export_xlsx` / `dasep_table_update` /
 * `dasep_table_delete`）与提示词里那 8 条业务表说明（`<mcp>` 引用、filter 语义、
 * update/delete 审批口径）**只在用户真的引用了全域数映表单时才有意义**：
 * 提示词自己就写着「`table` 只能取自 `<mcp>` 块的 table 属性，禁止从正文推断」——
 * 没有引用的时候，这套工具与说明既不可用也不可能用对，只是每轮固定消耗 + 诱导模型
 * 去试（然后 not-found）。
 *
 * 于是：**工具面与提示面共用这一个开关**（与 `chat-mode-store` 同一套「进程内镜像」机制）：
 *  - 工具面：`dasep-auto-tool-profile` 在 `system-prompt/assemble` 里按它裁 wire tools；
 *  - 提示面：`dasep-prompt` 在 `contexts` 里按它决定是否追加业务表说明段；
 *  - 判定入口仍是 `host/dasep-capability.ts#resolveTurnCapability`（两处都从那取）。
 *
 * ## 谁写它
 *
 * 前端每次提交前（`useChatSession.submit`）根据**本轮真正要发的文本**（已编码的
 * `<mcp>` / `<quote>` 块）算一次，经 `dasep-meta#sessionMeta/setFormRef` 写到本 store。
 *
 * 为什么不放到 DSH 侧自己从消息里嗅探：`system-prompt/assemble` 拿不到本轮消息
 * （vendor `AssembleContext` 只有 `{ scope, signal }`），而 assemble 又先于
 * `agent/pre-step` 触发 —— 宿主侧「上一步才看到消息」永远慢半拍，首轮必然漏。
 *
 * ## 缺省值
 *
 * 未登记 = `false`（不注入）。与 `chat-mode-store` 的缺省方向**刻意相反**：
 * 那边的误判代价是「用户什么都干不了」，这里只是「模型少四个用不上的工具」，
 * 而未引用表单时**本来就不该**用它们。
 */

/** sessionId → 本轮是否引用了业务表单（只登记 true，false 即删除，Map 不无界增长）。 */
const active = new Map<string, true>()

/** 记录某会话本轮的引用状态（`true` 登记；`false` 删除登记，回到缺省）。 */
export function setSessionFormRef(sessionId: string, on: boolean): void {
    if (sessionId === '') return
    if (on) active.set(sessionId, true)
    else active.delete(sessionId)
}

/** 读某会话本轮是否引用了业务表单（未登记 → `false`）。 */
export function getSessionFormRef(sessionId: string | undefined): boolean {
    if (typeof sessionId !== 'string' || sessionId === '') return false
    return active.get(sessionId) === true
}

/** 会话被删除 / 归档时清掉登记。 */
export function forgetSessionFormRef(sessionId: string): void {
    active.delete(sessionId)
}
