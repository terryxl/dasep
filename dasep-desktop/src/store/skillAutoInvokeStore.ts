/**
 * 技能自动调用总开关（设置 · 通用 · **技能自动调用**）。
 *
 * 语义与用户要求一致（2026-10-26 加）：
 *   - ON  = 走 DSH 默认逻辑：技能名 + 描述进 <available_skills> 目录，模型按匹配自动调用；
 *   - OFF = 禁止任何自动使用 —— 连名字和描述都不进上下文；只有用户手敲 /foo 引用才加载。
 *
 * 落盘位置：桌面端自身偏好配置（dasep-config 桥 → `~/.dasep/dasep-desktop/config.yml`
 * 的 `skillAutoInvoke`，见 host/dasep-config.ts）。与「工作步骤展示 / 模型调用链 /
 * 聊天历史文档展示 / 翻译语言 / 任务并发阀门」**同桥同文件**，只是不同顶层键 —— 加设置项只加键。
 *
 * 默认关（保持此前「禁止自动加入上下文」的语义；用户显式开启才走 DSH 默认加载逻辑）。
 *
 * 消费点（DSH 进程侧，自己读同一份 config.yml，按 mtime 热重载）：
 *   `host/dasep-skill-auto-invoke.ts` —— OFF 时剥掉 <available_skills> 目录消息 +
 *   对 `skill` 工具硬拒（兜底）；但 /foo 引用（tool-skill 第一个 pre-step 监听器直接注入正文，
 *   不走 skill 工具）不受影响，OFF 下仍可引用。这里改完下一次模型调用即生效，不必重启 DSH。
 *
 * 日志：所有 catch 分支落 app.log（scope `dasep-ui.skillAutoInvoke`，带 op / where）。
 */

import { useSyncExternalStore } from "react";
import { createRpcClient } from "@dasep-ai/component";
import { errorFields } from "@dasep-ai/component/src/chat-view/services/log.ts"
import { getDefaultLogger } from "@dasep-ai/common"

const client = createRpcClient();
const log = getDefaultLogger("dasep-ui.skillAutoInvoke");
const WHERE = "store/skillAutoInvokeStore.ts";

/** config.yml 顶层键。 */
const CONFIG_KEY = "skillAutoInvoke";
/** 代码写死的默认值（config.yml 缺失该键时使用）：默认关闭（禁止自动调用，仅 / 引用可用）。 */
const DEFAULT_ENABLED = false;

const listeners = new Set<() => void>();
let enabled: boolean = DEFAULT_ENABLED;
let inited = false;

function emit(): void {
  listeners.forEach((l) => l());
}

/** 订阅开关变化；返回退订函数（配合 useSyncExternalStore）。 */
export function subscribeSkillAutoInvoke(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
  };
}

/** 当前开关（稳定快照；非 React 的渲染路径也能读）。 */
export function getSkillAutoInvoke(): boolean {
  return enabled;
}

/** React 订阅 hook。 */
export function useSkillAutoInvoke(): boolean {
  return useSyncExternalStore(subscribeSkillAutoInvoke, getSkillAutoInvoke, getSkillAutoInvoke);
}

/** 启动时调用一次：从 config 桥读取开关（异步），读不到用代码默认（关闭）。 */
export async function initSkillAutoInvoke(): Promise<void> {
  if (inited) return;
  inited = true;
  try {
    const config = (await client.getDesktopConfig()) as Record<string, unknown>;
    const v = config[CONFIG_KEY];
    if (typeof v === "boolean") {
      enabled = v;
    } else {
      enabled = DEFAULT_ENABLED;
    }
    log.debug("读取技能自动调用开关", {
      op: "read",
      where: `${WHERE}#initSkillAutoInvoke`,
      fields: { enabled },
    });
  } catch (err) {
    enabled = DEFAULT_ENABLED;
    log.warn("读取技能自动调用开关失败，用默认（关闭）", {
      op: "read",
      where: `${WHERE}#initSkillAutoInvoke`,
      fields: errorFields(err),
    });
  }
  emit();
}

/**
 * 切换并持久化。乐观更新：先改内存快照让界面立刻跟手，再写 config 桥。
 * @returns true = 已落盘；false = 写入失败（本次生效但重启不保留，UI 应提示）。
 */
export async function setSkillAutoInvoke(next: boolean): Promise<boolean> {
  if (enabled === next) return true;
  enabled = next;
  emit();
  log.info(next ? "技能自动调用 = 开启（走 DSH 默认逻辑）" : "技能自动调用 = 关闭（禁止自动调用，仅 / 引用可用）", {
    op: "config",
    where: `${WHERE}#setSkillAutoInvoke`,
    fields: { enabled: next },
  });
  try {
    await client.setDesktopConfig({ [CONFIG_KEY]: next });
    return true;
  } catch (err) {
    log.warn("保存技能自动调用开关失败（本次生效，重启不保留）", {
      op: "config",
      where: `${WHERE}#setSkillAutoInvoke`,
      fields: errorFields(err, { enabled: next }),
    });
    return false;
  }
}
