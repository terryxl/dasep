/**
 * 工作步骤展示模式（设置 · 通用 · 工作步骤展示）。
 *
 * 取代原「思考执行链」布尔开关：四档显示模式控制模型输出过程（思考 / 工具调用 /
 * 工具结果 / 中间输出）的呈现密度。原开关仅布尔「是否展示完整过程」，现细分为
 * 四档，与 DSH 自带 UI 的「工作步骤展示」对齐（见 docs/dasep/model-output-presentation-gap.zh.md）。
 * 文件名保留 `thinkingChainStore.ts` 以最小化引用改动，语义已整体迁移到展示模式。
 *
 * 落盘位置：桌面端自身偏好配置（dasep-config 桥 → `~/.dasep/dasep-desktop/config.yml`
 * 的 `processDisplayMode`，见 host/dasep-config.ts）。与「模型调用链 / 聊天标签 /
 * 默认三模型 / 默认工作空间」同桥同文件，只是不同顶层键。
 *
 * 迁移：旧键 `thinkingChainEnabled`（布尔）在 init 时读取——`true`→`detailed`、
 * `false`→`standard`，缺失→默认 `standard`。新键写入后旧键不再使用（保留无害）。
 *
 * 四档语义（供渲染层消费；P0-B 工具卡片 / P1-A 过程分组 / P1-B 展示模式共用）：
 *  - compact  简洁：过程收起为一行摘要，调用链不收集（合并渲染开销最小，等价旧「关闭」）。
 *  - standard 标准（默认）：工具卡片折叠挂摘要、可展开；首段思考可见。
 *  - detailed 详细：工具卡片默认展开；全段思考展示。
 *  - verbose  完全展开：上述 + 内部原始明细（调用链 raw / 调试字段）。
 *
 * 日志：所有 catch 分支落 app.log（scope `dasep-ui.process-display`，带 op / where）。
 */

import { useSyncExternalStore } from "react";
import { createRpcClient } from "../services/client.ts";
import { errorFields } from "../services/log.ts"
import { getDefaultLogger } from "@dasep-ai/common"

const client = createRpcClient();
const log = getDefaultLogger("dasep-ui.process-display");
const WHERE = "store/thinkingChainStore.ts";

/** 四档展示模式。 */
export type ProcessDisplayMode = "compact" | "standard" | "detailed" | "verbose";

/** 设置 UI 用的有序选项（标签 → 取值）。 */
export const PROCESS_DISPLAY_MODES: ReadonlyArray<{ value: ProcessDisplayMode; label: string }> = [
  { value: "compact", label: "简洁" },
  { value: "standard", label: "标准" },
  { value: "detailed", label: "详细" },
  { value: "verbose", label: "完全展开" },
];

/** 配置键（新）。 */
const CONFIG_KEY = "processDisplayMode";
/** 旧键（迁移用，只读）。 */
const LEGACY_KEY = "thinkingChainEnabled";
/** 代码写死的默认值（config.yml 缺失该键时使用）。 */
const DEFAULT_MODE: ProcessDisplayMode = "standard";

const listeners = new Set<() => void>();
let mode: ProcessDisplayMode = DEFAULT_MODE;
let inited = false;

function emit(): void {
  listeners.forEach((l) => l());
}

/** 订阅模式变化；返回退订函数（配合 useSyncExternalStore）。 */
export function subscribeProcessDisplay(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
  };
}

/** 当前模式（稳定快照）。 */
export function getProcessDisplayMode(): ProcessDisplayMode {
  return mode;
}

/** React 订阅 hook。 */
export function useProcessDisplayMode(): ProcessDisplayMode {
  return useSyncExternalStore(subscribeProcessDisplay, getProcessDisplayMode, getProcessDisplayMode);
}

/**
 * 是否收集调用链（旧「思考执行链」收集开关的等价，供非 React 的流式帧处理读取）。
 * 简洁模式下不收集，省性能；其余模式收集（旧「开启」语义）。
 */
export function collectChainEnabled(): boolean {
  return mode !== "compact";
}

/** 启动读取：从 config 桥读取模式（异步），读不到用默认标准；旧布尔键迁移。 */
export async function initProcessDisplay(): Promise<void> {
  if (inited) return;
  inited = true;
  try {
    const config = (await client.getDesktopConfig()) as Record<string, unknown>;
    const v = config[CONFIG_KEY];
    if (v === "compact" || v === "standard" || v === "detailed" || v === "verbose") {
      mode = v;
    } else {
      const legacy = config[LEGACY_KEY];
      mode = legacy === true ? "detailed" : legacy === false ? "standard" : DEFAULT_MODE;
    }
    log.debug("读取工作步骤展示模式", {
      op: "read",
      where: `${WHERE}#initProcessDisplay`,
      fields: { mode },
    });
  } catch (err) {
    mode = DEFAULT_MODE;
    log.warn("读取工作步骤展示模式失败，用默认标准", {
      op: "read",
      where: `${WHERE}#initProcessDisplay`,
      fields: errorFields(err),
    });
  }
  emit();
}

/** 切换并持久化（config 桥失败时本次生效但不落盘）。 */
export async function setProcessDisplayMode(next: ProcessDisplayMode): Promise<void> {
  mode = next;
  emit();
  log.debug("设置工作步骤展示模式", {
    op: "config",
    where: `${WHERE}#setProcessDisplayMode`,
    fields: { mode: next },
  });
  try {
    await client.setDesktopConfig({ [CONFIG_KEY]: next });
  } catch (err) {
    log.warn("保存工作步骤展示模式失败（本次生效，重启不保留）", {
      op: "config",
      where: `${WHERE}#setProcessDisplayMode`,
      fields: errorFields(err, { mode: next }),
    });
  }
}
