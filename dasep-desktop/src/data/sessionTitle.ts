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
