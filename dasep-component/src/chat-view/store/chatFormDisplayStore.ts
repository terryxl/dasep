/**
 * 聊天页面表单展示模式（设置 · 通用 · 聊天页面表单展示模式）。
 *
 * 控制聊天页面里 MCP UI 表单/交互面板的**默认**展示状态：折叠 / 展开。
 * 折叠 = 面板收起为占位条（「表单已折叠」）；展开 = 面板直接展示完整交互 UI。
 * 渲染侧 McpUiRenderer 以此作为初始折叠态，用户仍可悬停手动折叠/展开（本地覆盖）。
 *
 * 落盘位置：桌面端自身偏好配置（dasep-config 桥 → `~/.dasep/dasep-desktop/config.yml`
 * 的 `chatFormDisplayMode`，见 host/dasep-config.ts）。与「工作步骤展示 / 模型调用链 /
 * 默认工作空间」同桥同文件，只是不同顶层键。
 *
 * 默认值：代码写死 `collapsed`（折叠），config.yml 缺失该键时使用。
 *
 * 日志：所有 catch 分支落 app.log（scope `dasep-ui.chat-form-display`，带 op / where）。
 */

import { useSyncExternalStore } from "react";
import { createRpcClient } from "../services/client.ts";
import { errorFields } from "../services/log.ts"
import { getDefaultLogger } from "@dasep-ai/common"

const client = createRpcClient();
const log = getDefaultLogger("dasep-ui.chat-form-display");
const WHERE = "store/chatFormDisplayStore.ts";

/** 聊天页面表单展示模式。 */
export type ChatFormDisplayMode = "collapsed" | "expanded";

/** 设置 UI 用的有序选项（标签 → 取值）。 */
export const CHAT_FORM_DISPLAY_MODES: ReadonlyArray<{ value: ChatFormDisplayMode; label: string }> = [
  { value: "collapsed", label: "折叠" },
  { value: "expanded", label: "展开" },
];

/** 配置键。 */
const CONFIG_KEY = "chatFormDisplayMode";
/** 代码写死的默认值（config.yml 缺失该键时使用）。 */
const DEFAULT_MODE: ChatFormDisplayMode = "collapsed";

const listeners = new Set<() => void>();
let mode: ChatFormDisplayMode = DEFAULT_MODE;
let inited = false;

function emit(): void {
  listeners.forEach((l) => l());
}

/** 订阅模式变化；返回退订函数（配合 useSyncExternalStore）。 */
export function subscribeChatFormDisplay(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
  };
}

/** 当前模式（稳定快照）。 */
export function getChatFormDisplayMode(): ChatFormDisplayMode {
  return mode;
}

/** React 订阅 hook。 */
export function useChatFormDisplayMode(): ChatFormDisplayMode {
  return useSyncExternalStore(subscribeChatFormDisplay, getChatFormDisplayMode, getChatFormDisplayMode);
}

/** 启动读取：从 config 桥读取模式（异步），读不到用默认折叠。 */
export async function initChatFormDisplay(): Promise<void> {
  if (inited) return;
  inited = true;
  try {
    const config = (await client.getDesktopConfig()) as Record<string, unknown>;
    const v = config[CONFIG_KEY];
    if (v === "collapsed" || v === "expanded") {
      mode = v;
    } else {
      mode = DEFAULT_MODE;
    }
    log.debug("读取聊天页面表单展示模式", {
      op: "read",
      where: `${WHERE}#initChatFormDisplay`,
      fields: { mode },
    });
  } catch (err) {
    mode = DEFAULT_MODE;
    log.warn("读取聊天页面表单展示模式失败，用默认折叠", {
      op: "read",
      where: `${WHERE}#initChatFormDisplay`,
      fields: errorFields(err),
    });
  }
  emit();
}

/** 切换并持久化（config 桥失败时本次生效但不落盘）。 */
export async function setChatFormDisplayMode(next: ChatFormDisplayMode): Promise<void> {
  mode = next;
  emit();
  log.debug("设置聊天页面表单展示模式", {
    op: "config",
    where: `${WHERE}#setChatFormDisplayMode`,
    fields: { mode: next },
  });
  try {
    await client.setDesktopConfig({ [CONFIG_KEY]: next });
  } catch (err) {
    log.warn("保存聊天页面表单展示模式失败（本次生效，重启不保留）", {
      op: "config",
      where: `${WHERE}#setChatFormDisplayMode`,
      fields: errorFields(err, { mode: next }),
    });
  }
}
