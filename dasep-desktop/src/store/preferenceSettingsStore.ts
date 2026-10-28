/**
 * 个人偏好两个开关（设置 · 我的偏好 · 标题行右侧）。
 *
 * 落盘位置：桌面端自身偏好配置（dasep-config 桥 → `~/.dasep/dasep-desktop/config.yml`
 * 的 `preferenceEnabled` / `preferenceInjectPrompt`，与「模型调用链」等同文件、同键值形态，
 * 只是不同顶层键）。
 *
 * 字段映射（与 app.json `preference` 节点同源——app.json 作为默认、config.yml 作为用户覆盖）：
 *   - `preferenceEnabled`      ↔ 「启用 / 禁用」（app.json `preference.enabled`，启动级总开关）
 *   - `preferenceInjectPrompt` ↔ 「自动收集」（app.json `preference.injectPrompt`，是否注入系统提示词）
 *
 * 语义（与用户约定一致）：
 *   - 默认 **关闭**（代码写死 {@link DEFAULT} = false；config.yml 与 app.json 缺失该键时回落，
 *     app.json 默认也是 false，两者一致）。用户需要时在设置页显式开启。
 *   - 读：先从 config 桥取；config 里有该键（且为布尔）→ 用它；否则用代码默认 false。
 *   - 写：布尔覆盖对应顶层键（浅合并 + 原子落盘），重启不丢。
 *
 * 日志：所有 catch 分支落 app.log（scope `dasep-ui.preference`，带 op / where）。
 */

import { useSyncExternalStore } from "react";
import { createRpcClient } from "@dasep-ai/component";
import { errorFields } from "@dasep-ai/component/src/chat-view/services/log.ts";
import { getDefaultLogger } from "@dasep-ai/common";

const client = createRpcClient();
const log = getDefaultLogger("dasep-ui.preference");
const WHERE = "store/preferenceSettingsStore.ts";

/** config.yml 顶层键：启用 / 禁用个人偏好系统（app.json `preference.enabled`）。 */
export const PREF_ENABLED_KEY = "preferenceEnabled";
/** config.yml 顶层键：自动收集 / 注入系统提示词（app.json `preference.injectPrompt`）。 */
export const PREF_INJECT_KEY = "preferenceInjectPrompt";
/** 代码写死的默认值（config.yml 缺失该键时使用，默认关闭）。 */
const DEFAULT = false;

const listeners = new Set<() => void>();
let enabled = DEFAULT;
let injectPrompt = DEFAULT;
let inited = false;

function emit(): void {
  listeners.forEach((l) => l());
}

/** 订阅任一开关变化；返回退订函数（配合 useSyncExternalStore）。 */
function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
  };
}

/** 当前「启用 / 禁用」开关（稳定快照）。 */
export function getPreferenceEnabled(): boolean {
  return enabled;
}

/** 当前「自动收集」开关（稳定快照）。 */
export function getPreferenceInjectPrompt(): boolean {
  return injectPrompt;
}

/** React 订阅 hook：启用 / 禁用。 */
export function usePreferenceEnabled(): boolean {
  return useSyncExternalStore(subscribe, getPreferenceEnabled, getPreferenceEnabled);
}

/** React 订阅 hook：自动收集。 */
export function usePreferenceInjectPrompt(): boolean {
  return useSyncExternalStore(subscribe, getPreferenceInjectPrompt, getPreferenceInjectPrompt);
}

/** 启动时调用一次：从 config 桥读取两个开关（异步），读不到用代码默认关闭。 */
export async function initPreferenceSettings(): Promise<void> {
  if (inited) return;
  inited = true;
  try {
    const config = (await client.getDesktopConfig()) as Record<string, unknown>;
    const e = config[PREF_ENABLED_KEY];
    enabled = e === true || e === false ? e : DEFAULT;
    const i = config[PREF_INJECT_KEY];
    injectPrompt = i === true || i === false ? i : DEFAULT;
    log.debug("读取个人偏好开关", {
      op: "read",
      where: `${WHERE}#initPreferenceSettings`,
      fields: { enabled, injectPrompt },
    });
  } catch (err) {
    enabled = DEFAULT;
    injectPrompt = DEFAULT;
    log.warn("读取个人偏好开关失败，用默认关闭", {
      op: "read",
      where: `${WHERE}#initPreferenceSettings`,
      fields: errorFields(err),
    });
  }
  emit();
}

/** 切换并持久化「启用 / 禁用」（config 桥失败时本次生效但不落盘）。 */
export async function setPreferenceEnabled(next: boolean): Promise<void> {
  enabled = next;
  emit();
  log.debug(next ? "开启个人偏好" : "关闭个人偏好", {
    op: "config",
    where: `${WHERE}#setPreferenceEnabled`,
    fields: { enabled: next },
  });
  try {
    await client.setDesktopConfig({ [PREF_ENABLED_KEY]: next });
  } catch (err) {
    log.warn("保存个人偏好开关失败（本次生效，重启不保留）", {
      op: "config",
      where: `${WHERE}#setPreferenceEnabled`,
      fields: errorFields(err, { enabled: next }),
    });
  }
}

/** 切换并持久化「自动收集」（config 桥失败时本次生效但不落盘）。 */
export async function setPreferenceInjectPrompt(next: boolean): Promise<void> {
  injectPrompt = next;
  emit();
  log.debug(next ? "开启自动收集" : "关闭自动收集", {
    op: "config",
    where: `${WHERE}#setPreferenceInjectPrompt`,
    fields: { injectPrompt: next },
  });
  try {
    await client.setDesktopConfig({ [PREF_INJECT_KEY]: next });
  } catch (err) {
    log.warn("保存自动收集开关失败（本次生效，重启不保留）", {
      op: "config",
      where: `${WHERE}#setPreferenceInjectPrompt`,
      fields: errorFields(err, { injectPrompt: next }),
    });
  }
}
