/**
 * 本地文件的两个动作：**打开文件** 与 **打开所在目录**（+ 二者共用的 RPC 单例）。
 *
 * 为什么抽成公共模块：模型回复侧（`FileLink` 卡片标题行的两个按钮、`AttachmentCard` 卡片
 * 底部的目录按钮）与用户消息侧（`AttachmentCard` 里 `UserAttachmentChip` 的悬停蒙层）
 * 干的是**同一件事**、走的是**同一对 RPC**（`dasep/fs/openFileAtLine`、`dasep/fs/revealPath`）。
 * 之前三处各写一份 `onReveal` / `onOpenX`，连日志文案都开始漂移；现在 RPC 与日志只此一处，
 * 调用方只负责「按钮态（busy/disabled）」这一层 UI 逻辑。
 *
 * 契约：两个动作**都不抛**（内部 catch 后记日志）。用户视角是「窗口没弹出来」，
 * 排查靠日志里的 `path` + `error`，所以失败必须记 error 级、带调用点 where。
 *
 * @module components/chat/markdown/fileActions
 */
import { createRpcClient } from "../../../services/client.ts";
import { getDefaultLogger } from "@dasep-ai/common"

const log = getDefaultLogger("dasep-ui.chat-file-action");

let clientSingleton: ReturnType<typeof createRpcClient> | null = null;

/** 模块级 RPC 单例：附件/文件卡片在聊天历史里实例很多，别每个实例各建一个客户端。 */
export function chatRpc(): ReturnType<typeof createRpcClient> {
  if (!clientSingleton) clientSingleton = createRpcClient();
  return clientSingleton;
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * 用系统默认应用打开本地文件；`line` 有值时后端优先用 VS Code `--goto` 定位到行
 * （未装编辑器则退化成默认应用打开，此时行号丢失，原因在结果 `error` 里）。
 *
 * @param path - 宿主绝对路径。
 * @param line - 可选行号（来自 markdown 链接的 `#L24`）。
 * @param where - 调用点标识（日志定位三件套之一），如 `chat/markdown/FileLink.tsx#onOpenText`。
 */
export async function openLocalFile(path: string, line: number | undefined, where: string): Promise<void> {
  try {
    await chatRpc().openFileAtLine(path, line);
  } catch (e) {
    log.error("打开本地文件失败", { op: "open", where, fields: { path, line, error: errorText(e) } });
  }
}

/**
 * 在**宿主机文件管理器**里打开该路径（后端语义：目录 → 进入该目录；文件 → 打开所在目录并选中）。
 *
 * @param path - 宿主绝对路径（`/` 分隔也会被后端转成原生分隔符，见 dasep-core reveal-path）。
 * @param where - 调用点标识。
 */
export async function revealLocalPath(path: string, where: string): Promise<void> {
  try {
    await chatRpc().revealPath(path);
  } catch (e) {
    log.error("打开所在目录失败", { op: "reveal", where, fields: { path, error: errorText(e) } });
  }
}
