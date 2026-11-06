/**
 * 长会话配置（设置 · 通用 · **长会话**；P0-1 骨架配置面）。
 *
 * ★ 落盘 = `~/.dasep/dasep-desktop/config.yml` 的 `longConversation` 顶层键 ——
 *   与「任务并发阀门 / 默认工作空间」**同一个文件、同一条桥、同一套读写**：
 *     读 → `client.getDesktopConfig()`，取顶层 `longConversation`；
 *     写 → `client.setDesktopConfig({ longConversation: {...} })`（顶层浅合并 + 原子落盘）。
 *   ★ 与数字员工的 `employeeModule.longConversation` **完全独立**：不同顶层键、各自 schema
 *     与默认值、各自持久化，互不影响。
 *
 * ★ 本组已全部接线（as-built 口径见 docs/dasep/long-conversation.zh.md §L11）：
 *   - slidingWindow 的 5 个参数（阈值 / 保留比例 / headroomTokens / maxTokens /
 *     retainTokens）由 scripts/compaction-override.mjs 生成、dev-all.js 注入 DSH
 *     **profile patch 顶层**的 compaction-basic（2026-11-06 方案 B；旧的「注入
 *     preset 子行」链路因 preset 从未激活已废弃。改后需重跑 dev-all + 重启 DSH，无 HMR）；
 *   - memory.retrieval.* 由 host/dasep-main-memory-inject.ts 消费；memory.enabled 管
 *     MAIN.md 蒸馏 + 注入（默认关 = 等价现状）。
 *
 * 类型 + 代码级默认值 + 逐字段清洗的**单一真源**在 dasep-common `long-conversation/config.ts`
 * （公共包，两端共用同一形状）；本 store 只负责「主程序侧默认值（长期记忆默认关）」+
 * 桥读写 + 快照订阅。
 *
 * 日志：scope `dasep-ui.longConversation`（与其它设置同款，便于在 app.log 里分辨改动来源）。
 */

import { useSyncExternalStore } from "react";
import { createRpcClient } from "@dasep-ai/component";
import {
  createDefaultLongConversationConfig,
  parseLongConversationConfig,
  getDefaultLogger,
  type LongConversationConfig,
} from "@dasep-ai/common";
import { errorFields } from "@dasep-ai/component/src/chat-view/services/log.ts";

const client = createRpcClient();
/** ★ 惰性构造：模块顶层零副作用（log.ts 自己也会走 RPC，避免任何加载期环）。 */
const log = () => getDefaultLogger("dasep-ui.longConversation");
const WHERE = "store/longConversationSettingsStore.ts";

/** config.yml 顶层键（与数字员工的 employeeModule.longConversation 同构但不同键）。 */
const CONFIG_KEY = "longConversation";

/**
 * 主程序侧默认值：与数字员工**同构**，差异只有一处 —— 长期记忆**默认关**（主程序任务对话
 * 现状无记忆注入，开关先立位；员工侧默认开，见 dasep-employee employee-settings.ts）。
 */
export const DEFAULT_LONG_CONVERSATION_CONFIG: LongConversationConfig =
  createDefaultLongConversationConfig({ memory: { enabled: false } });

/** 设置页要的快照：配置值（真源 config.yml）+ 读取失败原因。 */
export interface LongConversationSnapshot {
  /** 配置值；null = 尚未读到（加载中 / config 桥未挂载）。 */
  readonly values: LongConversationConfig | null;
  /** 读取失败原因（空 = 没失败过）；仅用于 UI 上的降级提示。 */
  readonly error: string | null;
}

const listeners = new Set<() => void>();
let snapshot: LongConversationSnapshot = { values: null, error: null };

function emit(): void {
  listeners.forEach((l) => l());
}

/** 订阅快照变化；返回退订函数（配合 useSyncExternalStore）。 */
export function subscribeLongConversation(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
  };
}

/** 当前快照（稳定引用，仅在变化时重建）。 */
export function getLongConversationConfig(): LongConversationSnapshot {
  return snapshot;
}

/** React 订阅 hook。 */
export function useLongConversationConfig(): LongConversationSnapshot {
  return useSyncExternalStore(subscribeLongConversation, getLongConversationConfig, getLongConversationConfig);
}

/**
 * 读一次长会话配置并落快照。**幂等**：main.tsx 启动时与设置页挂载时都会调，
 * 后调者覆盖先调者（都读同一份 config.yml，无副作用）；失败保留旧值只记 error
 * （与轮询降级同款：抖动不让控件闪成「不可用」）。
 */
export async function initLongConversationSettings(): Promise<void> {
  try {
    const config = (await client.getDesktopConfig()) as Record<string, unknown>;
    snapshot = {
      values: parseLongConversationConfig(config[CONFIG_KEY], DEFAULT_LONG_CONVERSATION_CONFIG),
      error: null,
    };
    log().debug("读取长会话配置", {
      op: "read",
      where: `${WHERE}#initLongConversationSettings`,
      fields: { values: snapshot.values },
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    snapshot = { values: snapshot.values, error: msg };
    log().warn("读取长会话配置失败（设置页显示为不可用）", {
      op: "read",
      where: `${WHERE}#initLongConversationSettings`,
      fields: errorFields(error, { kept: snapshot.values !== null }),
    });
  }
  emit();
}

/**
 * 改配置（由设置页传入**完整下一版** `longConversation` 对象）。
 *
 * ★ 写法与 `gateConfigStore#setGateConfig` 一致：**整体替换顶层键**（避免顶层浅合并时
 *   残留旧字段），再用**落盘后的整份配置**回读纠正脏值（手改 yml 的非法值在这里被归一）。
 * ★ 不校验字段 —— 逐字段清洗在 `parseLongConversationConfig`（dasep-common 单一真源）。
 * @returns true = 已落盘；false = 写入失败（本次未生效，UI 应提示「未保存」）。
 */
export async function setLongConversationConfig(next: LongConversationConfig): Promise<boolean> {
  try {
    const config = (await client.setDesktopConfig({
      [CONFIG_KEY]: next,
    })) as Record<string, unknown>;
    const values =
      config[CONFIG_KEY] === undefined
        ? next
        : parseLongConversationConfig(config[CONFIG_KEY], DEFAULT_LONG_CONVERSATION_CONFIG);
    snapshot = { values, error: null };
    log().info("长会话配置已保存到 config.yml（来自设置 · 通用）", {
      op: "config",
      where: `${WHERE}#setLongConversationConfig`,
      fields: { values },
    });
    emit();
    return true;
  } catch (error: unknown) {
    // 用户动作失败 = 业务失败：error 级（含 stack）+ 入参，别让它只体现在「点了没反应」。
    // 快照不动（写入失败 ≠ 状态变了）；失败提示由调用方按返回值自己表达。
    getDefaultLogger("dasep-ui.longConversation").error(
      `长会话配置保存失败：${error instanceof Error ? error.message : String(error)}`,
      {
        op: "config",
        where: `${WHERE}#setLongConversationConfig`,
        fields: errorFields(error, { input: next }),
      },
    );
    emit();
    return false;
  }
}
