/**
 * 会话显示名的**唯一规则** —— 左侧栏（AiSidebarWorkspaces）、工作空间浮层
 * （WorkspaceExplorer）与聊天页标题栏（chat/SessionTitleBar）共用，避免三处各写一份
 * 回退逻辑后出现「同一会话在不同地方叫不同名字」。
 *
 * 优先级：自定义标题（dasep_session_meta.user_title，改名写入）→「新会话」（空白会话）→
 * 「会话 <id 短片段>」（DSH 列表不含标题，只能给占位）。
 */
export function sessionDisplayTitle(
  sessionId: string,
  opts: { userTitle?: string | null; blank?: boolean } = {},
): string {
  const custom = typeof opts.userTitle === "string" ? opts.userTitle.trim() : "";
  if (custom) return custom;
  if (opts.blank) return "新会话";
  return `会话 ${sessionId.slice(0, 8)}`;
}

/**
 * 是否是「占位显示名」——即未命名会话的回退值（`sessionDisplayTitle` 的两个分支）。
 *
 * 用途：**占位名绝不允许写进 `dasep_session_meta.user_title`**。
 * 改名输入框是用显示名预填的，而显示名对未命名会话就是占位名；如果提交时只跟「当前显示名」
 * 比对，一旦用户按下回车前有别的写入把标题换成了真标题（例如刚落库的自动标题），
 * 预填的占位名就会被当成「新名字」写库 —— 库里有非空 user_title 后，自动标题会被
 * `autoTitle` 的「已有标题则跳过」判成已命名（cached=true），**该会话的自动标题从此永久失效**。
 * 所以改名路径一律先过这道闸；自动标题的「已有标题」判定也用它把历史脏数据当「未命名」处理。
 */
export function isPlaceholderTitle(sessionId: string, title: string): boolean {
  const t = title.trim();
  return t === "新会话" || t === `会话 ${sessionId.slice(0, 8)}`;
}
