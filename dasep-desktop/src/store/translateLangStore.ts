/**
 * 翻译语言（设置 · 通用 · **翻译语言**）。
 *
 * 聊天消息操作条里的「翻译」是**双向**的：中文 → 本项选定的外语，其它语言 → 简体中文。
 * 本项只决定「外语」是哪一种，默认英语（{@link DEFAULT_LANG}）。
 *
 * 落盘位置：桌面端自身偏好配置（dasep-config 桥 → `~/.dasep/dasep-desktop/config.yml`
 * 的 `translateLang`，见 host/dasep-config.ts）。与「聊天历史文档展示 / 默认操作权限 /
 * 任务并发阀门」**同桥同文件**，只是不同顶层键 —— 加设置项只加键，不用改 host 桥。
 * 存的是 **ISO 639-1 语言代码**（en / ja / …）而不是中文名：代码是稳定标识，改名不影响配置，
 * 也让手改 yml 更干净。
 *
 * ★ 真正的翻译在 **host 进程**（`host/dasep-meta.ts#translateText`）执行，它自己按 mtime
 *   读同一份 config.yml（不受本 store 影响，所以手改 yml 也立刻生效）。两边各有一份语言表：
 *   - 本文件 = UI 真源（中文名 + 顺序）；
 *   - `host/dasep-meta.ts#TRANSLATE_LANG_NAMES` = 提示词真源（英文名，模型才读得准）。
 *   **加语言必须两处一起加**，否则选了之后模型会按英文兜底（host 对未知代码回落 en）。
 *
 * 与「摘要」的区别：摘要是固定输出简体中文（SUMMARY_SYSTEM），不读本项。
 *
 * 日志：scope `dasep-ui.translateLang`，字段 `{op, where, fields}`。
 */

import { useSyncExternalStore } from "react";
import { createRpcClient } from "@dasep-ai/component";
import { errorFields } from "@dasep-ai/component/src/chat-view/services/log.ts"
import { getDefaultLogger } from "@dasep-ai/common"

const client = createRpcClient();
const log = getDefaultLogger("dasep-ui.translateLang");
const WHERE = "store/translateLangStore.ts";

/** 一种可选外语（`value` = ISO 639-1 代码）。 */
export interface TranslateLangOption {
  value: string;
  label: string;
}

/**
 * 全球主流外语 20 种（不含中文 —— 中文永远是另一侧，不需要选）。
 * 顺序即下拉框顺序：第 1 项是默认值。
 */
export const TRANSLATE_LANGS: ReadonlyArray<TranslateLangOption> = [
  { value: "en", label: "英语" },
  { value: "es", label: "西班牙语" },
  { value: "fr", label: "法语" },
  { value: "de", label: "德语" },
  { value: "ja", label: "日语" },
  { value: "ko", label: "韩语" },
  { value: "ru", label: "俄语" },
  { value: "pt", label: "葡萄牙语" },
  { value: "it", label: "意大利语" },
  { value: "ar", label: "阿拉伯语" },
  { value: "hi", label: "印地语" },
  { value: "th", label: "泰语" },
  { value: "vi", label: "越南语" },
  { value: "id", label: "印尼语" },
  { value: "tr", label: "土耳其语" },
  { value: "nl", label: "荷兰语" },
  { value: "pl", label: "波兰语" },
  { value: "uk", label: "乌克兰语" },
  { value: "fa", label: "波斯语" },
  { value: "he", label: "希伯来语" },
];

/** config.yml 顶层键。 */
const CONFIG_KEY = "translateLang";
/** 代码写死的默认值（config.yml 缺失该键 / 取值非法时使用）：英语。 */
const DEFAULT_LANG = "en";

const listeners = new Set<() => void>();
let lang: string = DEFAULT_LANG;
let inited = false;

function emit(): void {
  listeners.forEach((l) => l());
}

/** 取值是否合法（挡住手改 yml 的脏值 / 已下线的语言）。 */
function isLang(v: unknown): v is string {
  return typeof v === "string" && TRANSLATE_LANGS.some((o) => o.value === v);
}

/** 订阅语言变化；返回退订函数（配合 useSyncExternalStore）。 */
export function subscribeTranslateLang(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
  };
}

/** 当前语言代码（非 React 的渲染路径也能读）。 */
export function getTranslateLang(): string {
  return lang;
}

/** React 订阅 hook。 */
export function useTranslateLang(): string {
  return useSyncExternalStore(subscribeTranslateLang, getTranslateLang, getTranslateLang);
}

/** 启动时调用一次：读 config 桥（异步），读不到 / 非法 → 代码默认（英语）。 */
export async function initTranslateLang(): Promise<void> {
  if (inited) return;
  inited = true;
  try {
    const config = (await client.getDesktopConfig()) as Record<string, unknown>;
    const v = config[CONFIG_KEY];
    lang = isLang(v) ? v : DEFAULT_LANG;
    log.debug("读取翻译语言", {
      op: "read",
      where: `${WHERE}#initTranslateLang`,
      fields: { lang, raw: v === undefined ? null : String(v) },
    });
  } catch (err) {
    lang = DEFAULT_LANG;
    log.warn("读取翻译语言失败，用默认（英语）", {
      op: "read",
      where: `${WHERE}#initTranslateLang`,
      fields: errorFields(err),
    });
  }
  emit();
}

/**
 * 切换并持久化。乐观更新：先改内存快照让界面立刻跟手，再写 config 桥。
 * @returns true = 已落盘；false = 写入失败（本次生效但重启不保留，UI 应提示）。
 */
export async function setTranslateLang(next: string): Promise<boolean> {
  if (!isLang(next)) return false;
  if (lang === next) return true;
  lang = next;
  emit();
  log.info("翻译语言已切换", {
    op: "config",
    where: `${WHERE}#setTranslateLang`,
    fields: { lang: next },
  });
  try {
    await client.setDesktopConfig({ [CONFIG_KEY]: next });
    return true;
  } catch (err) {
    log.warn("保存翻译语言失败（本次生效，重启不保留）", {
      op: "config",
      where: `${WHERE}#setTranslateLang`,
      fields: errorFields(err, { lang: next }),
    });
    return false;
  }
}
