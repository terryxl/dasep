/**
 * 思考执行链开关（设置 · 通用 · 思考执行链）。
 *
 * 落盘位置：桌面端自身偏好配置（dasep-config 桥 → `~/.dasep/dasep-desktop/config.yml`
 * 的 `thinkingChainEnabled`，见 host/dasep-config.ts）。与「模型调用链 / 聊天标签 /
 * 默认三模型 / 默认工作空间」同桥同文件，只是不同顶层键。
 *
 * 语义（与用户约定一致）：
 *   - 默认**关闭**（代码写死 {@link DEFAULT_ENABLED} = false，config.yml 缺失该键时使用）。
 *   - 读：先从 config 桥取；config 里有该键（且为布尔）→ 用它；否则用代码默认。
 *   - 写：布尔覆盖 `thinkingChainEnabled` 顶层键（浅合并 + 原子落盘），重启不丢。
 *
 * 关闭的含义：聊天内每条 AI 回复的「思考执行」折叠块**只显示最后一次思考**（与本项目最初
 * 的行为一致）；开启后则全部展示（每次思考过程 + 工具调用 + 工具结果 + 中间模型回复）。
 * 「模型调用链」开关（modelChainStore）负责独立「调用链」入口，与本开关互不影响。
 *
 * 日志：所有 catch 分支落 app.log（scope `dasep-ui.thinking-chain`，带 op / where）。
 */

import { useSyncExternalStore } from "react";
import { createRpcClient } from "../dsh/client.ts";
import { errorFields, uiLogger } from "../dsh/log.ts";

const client = createRpcClient();
const log = uiLogger("dasep-ui.thinking-chain");
const WHERE = "data/thinkingChainStore.ts";

/** config.yml 顶层键。 */
const CONFIG_KEY = "thinkingChainEnabled";
/** 代码写死的默认值（config.yml 缺失该键时使用）。 */
const DEFAULT_ENABLED = false;

const listeners = new Set<() => void>();
let enabled = DEFAULT_ENABLED;
let inited = false;

function emit(): void {
  listeners.forEach((l) => l());
}

/** 订阅开关变化；返回退订函数（配合 useSyncExternalStore）。 */
export function subscribeThinkingChain(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
  };
}

/** 当前开关（稳定快照）。 */
export function getThinkingChainEnabled(): boolean {
  return enabled;
}

/** React 订阅 hook。 */
export function useThinkingChainEnabled(): boolean {
  return useSyncExternalStore(subscribeThinkingChain, getThinkingChainEnabled, getThinkingChainEnabled);
}

/** 启动时调用一次：从 config 桥读取开关（异步），读不到用代码默认关闭。 */
export async function initThinkingChain(): Promise<void> {
  if (inited) return;
  inited = true;
  try {
    const config = (await client.getDesktopConfig()) as Record<string, unknown>;
    const v = config[CONFIG_KEY];
    enabled = v === true || v === false ? v : DEFAULT_ENABLED;
    log.debug("读取思考执行链开关", {
      op: "read",
      where: `${WHERE}#initThinkingChain`,
      fields: { enabled },
    });
  } catch (err) {
    enabled = DEFAULT_ENABLED;
    log.warn("读取思考执行链开关失败，用默认关闭", {
      op: "read",
      where: `${WHERE}#initThinkingChain`,
      fields: errorFields(err),
    });
  }
  emit();
}

/** 切换并持久化（config 桥失败时本次生效但不落盘）。 */
export async function setThinkingChainEnabled(next: boolean): Promise<void> {
  enabled = next;
  emit();
  log.debug(next ? "开启思考执行链" : "关闭思考执行链", {
    op: "config",
    where: `${WHERE}#setThinkingChainEnabled`,
    fields: { enabled: next },
  });
  try {
    await client.setDesktopConfig({ [CONFIG_KEY]: next });
  } catch (err) {
    log.warn("保存思考执行链开关失败（本次生效，重启不保留）", {
      op: "config",
      where: `${WHERE}#setThinkingChainEnabled`,
      fields: errorFields(err, { enabled: next }),
    });
  }
}
