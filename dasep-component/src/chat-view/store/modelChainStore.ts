/**
 * 模型调用链开关（设置 · 通用 · 模型调用链）。
 *
 * 落盘位置：桌面端自身偏好配置（dasep-config 桥 → `~/.dasep/dasep-desktop/config.yml`
 * 的 `modelChainEnabled`，见 host/dasep-config.ts）。与「聊天标签 / 默认三模型 / 默认工作空间」
 * 同桥同文件，只是不同顶层键。
 *
 * 语义（与用户约定一致）：
 *   - 默认**关闭**（代码写死 {@link DEFAULT_ENABLED} = false，config.yml 缺失该键时使用）。
 *   - 读：先从 config 桥取；config 里有该键（且为布尔）→ 用它；否则用代码默认。
 *   - 写：布尔覆盖 `modelChainEnabled` 顶层键（浅合并 + 原子落盘），重启不丢。
 *
 * 关闭的含义：聊天窗口不显示独立的「调用链」tab 入口。调用链事件**始终收集**——
 * 聊天历史内每条 AI 回复的「思考执行」块需要展示工具调用 / 工具结果 / 临时输出，
 * 不依赖此开关；开关只控制独立「调用链」入口（见 pages/Chat.tsx）。
 *
 * 日志：所有 catch 分支落 app.log（scope `dasep-ui.model-chain`，带 op / where）。
 */

import { useSyncExternalStore } from "react";
import { createRpcClient } from "../services/client.ts";
import { errorFields } from "../services/log.ts"
import { getDefaultLogger } from "@dasep-ai/common"

const client = createRpcClient();
const log = getDefaultLogger("dasep-ui.model-chain");
const WHERE = "store/modelChainStore.ts";

/** config.yml 顶层键。 */
const CONFIG_KEY = "modelChainEnabled";
/** 代码写死的默认值（config.yml 缺失该键时使用）。 */
const DEFAULT_ENABLED = false;

const listeners = new Set<() => void>();
let enabled = DEFAULT_ENABLED;
let inited = false;

function emit(): void {
  listeners.forEach((l) => l());
}

/** 订阅开关变化；返回退订函数（配合 useSyncExternalStore）。 */
export function subscribeModelChain(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
  };
}

/** 当前开关（稳定快照）。 */
export function getModelChainEnabled(): boolean {
  return enabled;
}

/** React 订阅 hook。 */
export function useModelChainEnabled(): boolean {
  return useSyncExternalStore(subscribeModelChain, getModelChainEnabled, getModelChainEnabled);
}

/** 启动时调用一次：从 config 桥读取开关（异步），读不到用代码默认关闭。 */
export async function initModelChain(): Promise<void> {
  if (inited) return;
  inited = true;
  try {
    const config = (await client.getDesktopConfig()) as Record<string, unknown>;
    const v = config[CONFIG_KEY];
    enabled = v === true || v === false ? v : DEFAULT_ENABLED;
    log.debug("读取模型调用链开关", {
      op: "read",
      where: `${WHERE}#initModelChain`,
      fields: { enabled },
    });
  } catch (err) {
    enabled = DEFAULT_ENABLED;
    log.warn("读取模型调用链开关失败，用默认关闭", {
      op: "read",
      where: `${WHERE}#initModelChain`,
      fields: errorFields(err),
    });
  }
  emit();
}

/** 切换并持久化（config 桥失败时本次生效但不落盘）。 */
export async function setModelChainEnabled(next: boolean): Promise<void> {
  enabled = next;
  emit();
  log.debug(next ? "开启模型调用链" : "关闭模型调用链", {
    op: "config",
    where: `${WHERE}#setModelChainEnabled`,
    fields: { enabled: next },
  });
  try {
    await client.setDesktopConfig({ [CONFIG_KEY]: next });
  } catch (err) {
    log.warn("保存模型调用链开关失败（本次生效，重启不保留）", {
      op: "config",
      where: `${WHERE}#setModelChainEnabled`,
      fields: errorFields(err, { enabled: next }),
    });
  }
}
