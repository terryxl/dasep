/**
 * 聊天历史文档展示模式（设置 · 通用 · **聊天历史文档展示模式**）。
 *
 * 控制模型回复里本地文档的呈现方式，两档：
 *   - `preview` 预览模式（代码默认 {@link DEFAULT_MODE}）：路径渲染成文档卡片，
 *     图片 / Markdown 可直接展开预览；
 *   - `text` 文本模式：正文里所有可打开的路径地址一律保持**原始文字**，
 *     不升级成文档卡片、不做图片缩略图。
 * 只作用于**展示层**：不改消息内容、不影响文件本身（文本模式下路径退回纯文本，
 * 自然就没有「打开文件」按钮了 —— 这是预期的）。
 *
 * 落盘位置：桌面端自身偏好配置（dasep-config 桥 → `~/.dasep/dasep-desktop/config.yml`
 * 的 `chatDocDisplay`，见 host/dasep-config.ts）。与「工作步骤展示 / 模型调用链 /
 * 默认工作空间 / 任务并发阀门」**同桥同文件**，只是不同顶层键 —— 加设置项只加键。
 * 取值用字符串档位（而不是布尔）与 UI 的 tab 一一对应，也让手改 config.yml 更直观；
 * 与 `processDisplayMode` 同款。键名从早期的布尔键 `chatDocPreview` 改过来（未发布，不留迁移）。
 *
 * 消费点（两处，都自己订阅 store，不从聊天页透传 prop —— 实例太多）：
 *   1. `components/chat/markdown/MarkdownText.tsx` —— 它本来就有一个 `linkFiles`
 *      参数控制「是否把本地路径升级为 FileLink 卡片」，本档位与它取**与**：
 *      `linkFiles && mode === "preview"`。用户提问侧（ChatHistory 传 `linkFiles=false`）
 *      的既有语义不变，只是文本模式下会把两侧可打开的路径一并退回文字。
 *   2. `components/chat/markdown/AttachmentCard.tsx` —— 模型回复里的附件卡片按
 *      `attachmentId` 取文件，**没有**可直接退回的「原始路径文字」，文本模式下退成
 *      **纯文件名一行**（{@link AttachmentTextList}），并且不再挂 AttachmentItem
 *      ⇒ 连 `readAttachment` 的 RPC 都不发。
 *
 * 日志：所有 catch 分支落 app.log（scope `dasep-ui.docDisplay`，带 op / where）。
 */

import { useSyncExternalStore } from "react";
import { createRpcClient } from "../services/client.ts";
import { errorFields } from "../services/log.ts"
import { getDefaultLogger } from "@dasep-ai/common"

const client = createRpcClient();
const log = getDefaultLogger("dasep-ui.docDisplay");
const WHERE = "store/docPreviewStore.ts";

/** 两档展示模式。 */
export type ChatDocDisplayMode = "preview" | "text";

/** 设置 UI 用的有序选项（标签 → 取值），顺序即 tab 顺序。 */
export const CHAT_DOC_DISPLAY_MODES: ReadonlyArray<{ value: ChatDocDisplayMode; label: string }> = [
  { value: "preview", label: "预览模式" },
  { value: "text", label: "文本模式" },
];

/** config.yml 顶层键。 */
const CONFIG_KEY = "chatDocDisplay";
/** 旧布尔键（早期实现用过，只读兼容：true → preview、false → text）。 */
const LEGACY_KEY = "chatDocPreview";
/** 代码写死的默认值（config.yml 缺失该键时使用）：默认预览模式。 */
const DEFAULT_MODE: ChatDocDisplayMode = "preview";

const listeners = new Set<() => void>();
let mode: ChatDocDisplayMode = DEFAULT_MODE;
let inited = false;

function emit(): void {
  listeners.forEach((l) => l());
}

/** 取值是否合法（挡住手改 yml 的脏值）。 */
function isMode(v: unknown): v is ChatDocDisplayMode {
  return v === "preview" || v === "text";
}

/** 订阅模式变化；返回退订函数（配合 useSyncExternalStore）。 */
export function subscribeChatDocDisplay(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
  };
}

/** 当前模式（稳定快照；非 React 的渲染路径也能读）。 */
export function getChatDocDisplay(): ChatDocDisplayMode {
  return mode;
}

/** React 订阅 hook。 */
export function useChatDocDisplay(): ChatDocDisplayMode {
  return useSyncExternalStore(subscribeChatDocDisplay, getChatDocDisplay, getChatDocDisplay);
}

/** 启动时调用一次：从 config 桥读取档位（异步），读不到用代码默认（预览模式）。 */
export async function initChatDocDisplay(): Promise<void> {
  if (inited) return;
  inited = true;
  try {
    const config = (await client.getDesktopConfig()) as Record<string, unknown>;
    const v = config[CONFIG_KEY];
    if (isMode(v)) {
      mode = v;
    } else {
      // 旧布尔键兼容（true = 预览、false = 文本）；两者都没有才回落默认。
      const legacy = config[LEGACY_KEY];
      mode = legacy === true ? "preview" : legacy === false ? "text" : DEFAULT_MODE;
    }
    log.debug("读取聊天历史文档展示模式", {
      op: "read",
      where: `${WHERE}#initChatDocDisplay`,
      fields: { mode },
    });
  } catch (err) {
    mode = DEFAULT_MODE;
    log.warn("读取聊天历史文档展示模式失败，用默认（预览模式）", {
      op: "read",
      where: `${WHERE}#initChatDocDisplay`,
      fields: errorFields(err),
    });
  }
  emit();
}

/**
 * 切换并持久化。乐观更新：先改内存快照让界面立刻跟手，再写 config 桥。
 * @returns true = 已落盘；false = 写入失败（本次生效但重启不保留，UI 应提示）。
 */
export async function setChatDocDisplay(next: ChatDocDisplayMode): Promise<boolean> {
  if (mode === next) return true;
  mode = next;
  emit();
  log.info(next === "preview" ? "聊天历史文档展示 = 预览模式" : "聊天历史文档展示 = 文本模式", {
    op: "config",
    where: `${WHERE}#setChatDocDisplay`,
    fields: { mode: next },
  });
  try {
    await client.setDesktopConfig({ [CONFIG_KEY]: next });
    return true;
  } catch (err) {
    log.warn("保存聊天历史文档展示模式失败（本次生效，重启不保留）", {
      op: "config",
      where: `${WHERE}#setChatDocDisplay`,
      fields: errorFields(err, { mode: next }),
    });
    return false;
  }
}
