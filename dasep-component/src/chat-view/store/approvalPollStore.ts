/**
 * 审批挂起轮询配置（设置 · 通用 · **审批状态轮询**）。
 *
 * 控制聊天页授权条（PermissionAskBar）后台拉 `approval/pending` 的节奏：
 *   - `enabled: false`（代码默认，2026-11-14 用户口径「默认关闭」）：**不做空闲轮询** ——
 *     只在挂载/切会话时立即拍一拍 + 回合在跑或有挂起 ask 时快拍（800ms）。
 *     空闲时零后台请求；新回合开始时 `working` 变化会重启轮询 effect，审批条不丢。
 *   - `enabled: true`：空闲期按 `idleSec`（秒，默认 30）定时拍一拍。
 *
 * 落盘位置：桌面端自身偏好配置（dasep-config 桥 → `~/.dasep/dasep-desktop/config.yml`
 * 的 `approvalPoll` 顶层键，见 host/dasep-config.ts）。与「聊天历史文档展示 /
 * 翻译语言 / 技能自动调用 / 任务并发阀门」**同桥同文件**，只是不同顶层键 —— 加设置项只加键。
 *
 * 消费点：
 *   1. `components/chat/PermissionAskBar.tsx` —— schedule() 每排下一拍时现读本 store
 *      （getApprovalPollConfig），开关/频率改动即时生效；另订阅本 store，开关打开时
 *      立刻唤醒已停摆的空闲循环（关掉则下一拍自然停）。
 *   2. `dasep-desktop/src/pages/setting/GeneralSettings.tsx` —— 设置页读写入口
 *      （经 `@dasep-ai/component` 深路径导入，与 thinkingChainStore 等同款；
 *      壳对 `@dasep-ai/component` 裸名 alias 到 src 源码入口，单实例无双快照问题）。
 *
 * ⚠️ 任务中心面板打开时 taskCenterStore 的 3s 综合拍（jobs + approval/pending +
 * ticket-list）**不受本设置约束**：面板是用户主动展开看的，且有「无订阅者不发请求」
 * 总闸 —— 别在这里顺带把它改了，口径见 store/taskCenterStore.ts 头注释。
 *
 * 日志：scope `dasep-ui.approvalPoll`。
 */

import { useSyncExternalStore } from "react";
import { createRpcClient } from "../services/client.ts";
import { errorFields } from "../services/log.ts"
import { getDefaultLogger } from "@dasep-ai/common"

const client = createRpcClient();
const log = getDefaultLogger("dasep-ui.approvalPoll");
const WHERE = "store/approvalPollStore.ts";

/** config.yml 顶层键。 */
const CONFIG_KEY = "approvalPoll";

/** 代码默认开关：关闭（用户 2026-11-14 口径「默认关闭」）。 */
export const APPROVAL_POLL_DEFAULT_ENABLED = false;
/** 代码默认空闲频率：30 秒（用户口径「默认30秒」）。 */
export const APPROVAL_POLL_DEFAULT_IDLE_SEC = 30;
/** 空闲频率下限（秒）：再小就失去「降频」意义（执行中快拍 800ms 是另一条不受此控的路径）。 */
export const APPROVAL_POLL_IDLE_SEC_MIN = 5;
/** 空闲频率上限（秒）：一小时。 */
export const APPROVAL_POLL_IDLE_SEC_MAX = 3600;

/** 一份生效配置：开关 + 空闲轮询频率（秒）。 */
export interface ApprovalPollConfig {
  enabled: boolean;
  idleSec: number;
}

const DEFAULTS: ApprovalPollConfig = {
  enabled: APPROVAL_POLL_DEFAULT_ENABLED,
  idleSec: APPROVAL_POLL_DEFAULT_IDLE_SEC,
};

const listeners = new Set<() => void>();
let values: ApprovalPollConfig = { ...DEFAULTS };
let inited = false;

function emit(): void {
  listeners.forEach((l) => l());
}

/**
 * 解析 config.yml 里的 `approvalPoll` 键（手改脏值逐项兜底，不整体拒绝）。
 * 键缺失 / 结构不对 → null（调用方回落代码默认）。
 */
function parseApprovalPoll(raw: unknown): ApprovalPollConfig | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  const enabled = typeof v.enabled === "boolean" ? v.enabled : DEFAULTS.enabled;
  let idleSec = DEFAULTS.idleSec;
  if (typeof v.idleSec === "number" && Number.isFinite(v.idleSec)) {
    idleSec = Math.min(
      APPROVAL_POLL_IDLE_SEC_MAX,
      Math.max(APPROVAL_POLL_IDLE_SEC_MIN, Math.round(v.idleSec)),
    );
  }
  return { enabled, idleSec };
}

/** 订阅配置变化；返回退订函数（配合 useSyncExternalStore）。 */
export function subscribeApprovalPoll(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
  };
}

/** 当前生效配置（稳定快照；非 React 的渲染路径也能读 —— PermissionAskBar#schedule 用）。 */
export function getApprovalPollConfig(): ApprovalPollConfig {
  return values;
}

/** React 订阅 hook（设置页用）。 */
export function useApprovalPollConfig(): ApprovalPollConfig {
  return useSyncExternalStore(subscribeApprovalPoll, getApprovalPollConfig, getApprovalPollConfig);
}

/**
 * 读取一次（幂等）：从 config 桥读 `approvalPoll` 键，读不到 / 失败用代码默认
 * （默认关闭 · 30 秒）。PermissionAskBar 与设置页挂载时都会调，靠 inited 去重。
 */
export async function initApprovalPollConfig(): Promise<void> {
  if (inited) return;
  inited = true;
  try {
    const config = (await client.getDesktopConfig()) as Record<string, unknown>;
    const parsed = parseApprovalPoll(config[CONFIG_KEY]);
    if (parsed !== null) values = parsed;
    log.debug("读取审批挂起轮询配置", {
      op: "read",
      where: `${WHERE}#initApprovalPollConfig`,
      fields: { ...values, fromConfig: parsed !== null },
    });
  } catch (err) {
    values = { ...DEFAULTS };
    log.warn("读取审批挂起轮询配置失败，用默认（关闭 · 30 秒）", {
      op: "read",
      where: `${WHERE}#initApprovalPollConfig`,
      fields: errorFields(err),
    });
  }
  emit();
}

/**
 * 改配置（开关 / 频率）。乐观更新：先改内存快照让界面与轮询节奏立刻跟手，再写 config 桥。
 * ★ **整键替换**（两键一起写）—— dasep-config set 是顶层浅合并，只写单键会让另一键
 *   回落默认，把用户刚设的频率冲掉。
 * @returns true = 已落盘；false = 写入失败（本次生效但重启不保留，UI 应提示）。
 */
export async function setApprovalPollConfig(patch: Partial<ApprovalPollConfig>): Promise<boolean> {
  const next: ApprovalPollConfig = {
    enabled: typeof patch.enabled === "boolean" ? patch.enabled : values.enabled,
    idleSec:
      typeof patch.idleSec === "number" && Number.isFinite(patch.idleSec)
        ? Math.min(
            APPROVAL_POLL_IDLE_SEC_MAX,
            Math.max(APPROVAL_POLL_IDLE_SEC_MIN, Math.round(patch.idleSec)),
          )
        : values.idleSec,
  };
  const changed = next.enabled !== values.enabled || next.idleSec !== values.idleSec;
  values = next;
  if (changed) emit();
  log.info("审批挂起轮询配置已更新", {
    op: "config",
    where: `${WHERE}#setApprovalPollConfig`,
    fields: { ...next },
  });
  try {
    await client.setDesktopConfig({ [CONFIG_KEY]: { enabled: next.enabled, idleSec: next.idleSec } });
    return true;
  } catch (err) {
    log.warn("保存审批挂起轮询配置失败（本次生效，重启不保留）", {
      op: "config",
      where: `${WHERE}#setApprovalPollConfig`,
      fields: errorFields(err, { ...next }),
    });
    return false;
  }
}
