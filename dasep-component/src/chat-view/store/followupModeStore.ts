/**
 * 执行中追加消息模式（设置 · 通用 · **执行中追加消息**）。
 *
 * 模型正在运行（思考/工具执行）时，聊天输入框上方出现「执行中追加草稿条」，点发送即把
 * 这条消息**追加**进当前会话。DSH 原生支持两种追加语义（`session/prompt` 的 `mode`）：
 *   - `steer` 打断模式（代码默认 {@link DEFAULT_MODE}）：消息进 `agent.inbox.next-step`，
 *     正在运行的那一轮在**当前步骤边界**（本轮模型调用/工具调用返回后）立即读取 = 打断当前任务；
 *   - `queue` 排队模式：消息进 `agent.inbox.next-turn`，当前轮**读不到**它，本轮结束后
 *     `turn/end` 主循环自动开下一轮按序处理 = 排到当前任务之后。
 *
 * 消费点：`components/chat/useChatSession.ts#submit` 下发 `session/prompt` 时取本 store
 * 的当前档位（发送唯一入口；正常提问时会话空闲，两档等价，只有「执行中追加」才有差异）。
 * 数字员工单聊前端（dasep-employee ChatPanel）经 `submit({ mode })` 显式覆盖，走它自己的
 * `employeeModule.chat.followupMode` 配置 —— 两套配置相互独立。
 *
 * 落盘位置：桌面端自身偏好配置（dasep-config 桥 → `~/.dasep/dasep-desktop/config.yml`
 * 的 `followupMode`，见 host/dasep-config.ts）。与「工作步骤展示 / 模型调用链 /
 * 聊天历史文档展示模式」**同桥同文件**，只是不同顶层键 —— 加设置项只加键。
 *
 * 日志：所有 catch 分支落 app.log（scope `dasep-ui.followupMode`，带 op / where）。
 */

import { useSyncExternalStore } from "react";
import { createRpcClient } from "../services/client.ts";
import { errorFields } from "../services/log.ts"
import { getDefaultLogger } from "@dasep-ai/common"

const client = createRpcClient();
const log = getDefaultLogger("dasep-ui.followupMode");
const WHERE = "store/followupModeStore.ts";

/** 两档追加消息模式。 */
export type FollowupMode = "steer" | "queue";

/** 设置 UI 用的有序选项（标签 → 取值），顺序即 tab 顺序。 */
export const FOLLOWUP_MODES: ReadonlyArray<{ value: FollowupMode; label: string }> = [
  { value: "steer", label: "打断" },
  { value: "queue", label: "排队" },
];

/** config.yml 顶层键。 */
const CONFIG_KEY = "followupMode";
/** 代码写死的默认值（config.yml 缺失该键时使用）：默认打断模式（用户口径 2026-11-04）。 */
const DEFAULT_MODE: FollowupMode = "steer";

const listeners = new Set<() => void>();
let mode: FollowupMode = DEFAULT_MODE;
let inited = false;

function emit(): void {
  listeners.forEach((l) => l());
}

/** 取值是否合法（挡住手改 yml 的脏值）。 */
function isMode(v: unknown): v is FollowupMode {
  return v === "steer" || v === "queue";
}

/** 订阅模式变化；返回退订函数（配合 useSyncExternalStore）。 */
export function subscribeFollowupMode(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
  };
}

/** 当前模式（稳定快照；非 React 的渲染路径也能读，submit 用它）。 */
export function getFollowupMode(): FollowupMode {
  return mode;
}

/** React 订阅 hook。 */
export function useFollowupMode(): FollowupMode {
  return useSyncExternalStore(subscribeFollowupMode, getFollowupMode, getFollowupMode);
}

/** 启动时调用一次：从 config 桥读取档位（异步），读不到用代码默认（打断模式）。 */
export async function initFollowupMode(): Promise<void> {
  if (inited) return;
  inited = true;
  try {
    const config = (await client.getDesktopConfig()) as Record<string, unknown>;
    const v = config[CONFIG_KEY];
    mode = isMode(v) ? v : DEFAULT_MODE;
    log.debug("读取执行中追加消息模式", {
      op: "read",
      where: `${WHERE}#initFollowupMode`,
      fields: { mode },
    });
  } catch (err) {
    mode = DEFAULT_MODE;
    log.warn("读取执行中追加消息模式失败，用默认（打断模式）", {
      op: "read",
      where: `${WHERE}#initFollowupMode`,
      fields: errorFields(err),
    });
  }
  emit();
}

/**
 * 切换并持久化。乐观更新：先改内存快照让界面立刻跟手，再写 config 桥。
 * @returns true = 已落盘；false = 写入失败（本次生效但重启不保留）。
 * 注：设置页（GeneralSettings）按「修改直接保存、无未保存提示」范式调用，忽略返回值；
 * 写盘失败由本 store 的日志兜底（scope dasep-ui.followupMode），不打扰界面。
 */
export async function setFollowupMode(next: FollowupMode): Promise<boolean> {
  if (mode === next) return true;
  mode = next;
  emit();
  log.info(next === "steer" ? "执行中追加消息 = 打断模式" : "执行中追加消息 = 排队模式", {
    op: "config",
    where: `${WHERE}#setFollowupMode`,
    fields: { mode: next },
  });
  try {
    await client.setDesktopConfig({ [CONFIG_KEY]: next });
    return true;
  } catch (err) {
    log.warn("保存执行中追加消息模式失败（本次生效，重启不保留）", {
      op: "config",
      where: `${WHERE}#setFollowupMode`,
      fields: errorFields(err, { mode: next }),
    });
    return false;
  }
}
