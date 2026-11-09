/**
 * 消息操作行「复制元数据」按钮的共用件（单聊 EmployeeChatMessages / 群聊 TeamChat 各用一份）。
 *
 * payload 由两个组件就近组装（各自手里的字段不同：单聊是 DSH 会话坐标，群聊是 SQLite 行坐标），
 * 这里只收口两件容易漂移的小事：按钮 tip 文案 + 剪贴板写入的降级路径。
 * 不引 @dasep-ai/component 的 toast —— 模块前端的值导入要同步 keepExportsAtRuntime，
 * 用按钮自身的 data-tip 回显「已复制」更轻。
 */

/** 四个 hover 按钮里「复制元数据」那颗的 tip 文案。 */
export const COPY_METADATA_TIP = '复制消息元数据（ID / 时间 / 序号 / 模型请求，JSON）'

/**
 * 写剪贴板：优先 navigator.clipboard；webview 下该 API 常不可用 →
 * 隐藏 textarea + execCommand 兜底（与壳 ChatHistory#copyMetadata 同款）。
 * 返回是否真的写成功，调用方据此把 tip 切成「已复制 / 复制失败」。
 */
export async function writeClipboard(text: string): Promise<boolean> {
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text)
            return true
        }
    } catch {
        // 落到下面的降级路径
    }
    try {
        const ta = document.createElement('textarea')
        ta.value = text
        ta.style.position = 'fixed'
        ta.style.opacity = '0'
        document.body.appendChild(ta)
        ta.select()
        const ok = document.execCommand('copy')
        ta.remove()
        return ok
    } catch {
        return false
    }
}
