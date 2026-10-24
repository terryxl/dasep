/**
 * 自动化（automation）数据与类型 —— 纯数据，无 React、无浏览器 API。
 *
 * 一条自动化 = 名称 + 提示词 + 工作空间 + 执行频率 + 有效期。
 * 执行频率/有效期各自独立组件；框架期本地状态。
 */

/* ===== 执行频率 ===== */

/** 周期模式下的周期种类。 */
export type CycleKind = "once" | "daily" | "weekly" | "biweekly" | "monthly" | "yearly";

/** 频率模式：周期 / 间隔。 */
export type FreqMode = "cycle" | "interval";

/** 星期：0=周一 … 6=周日。 */
export type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export const WEEKDAY_NAMES = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"] as const;

/** 周期选项（对应选择设置）。 */
export const CYCLE_KINDS: { id: CycleKind; label: string }[] = [
  { id: "once", label: "单次" },
  { id: "daily", label: "每天" },
  { id: "weekly", label: "每周" },
  { id: "biweekly", label: "双周" },
  { id: "monthly", label: "每月" },
  { id: "yearly", label: "每年" },
];

/**
 * 执行频率配置。
 * - 周期模式（mode="cycle"）：kind + time；周/双周带 weekdays，每月带 monthlyDay，
 *   每年带 month+day，单次带 onceAt。
 * - 间隔模式（mode="interval"）：intervalHours + weekdays（每周几，可多选）。
 */
export interface Frequency {
  mode: FreqMode;
  kind: CycleKind;
  /** 时刻 "HH:mm"。 */
  time: string;
  /** 选了哪些日子执行（周/双周用；间隔模式也用它表示「每周几」）。 */
  weekdays: Weekday[];
  /** 每月第几天（"1"–"31"）。 */
  monthlyDay: string;
  /** 每年哪个月（"1"–"12"）。 */
  month: string;
  /** 每年第几天（"1"–"31"）。 */
  day: string;
  /** 单次的日期时间（datetime-local 值）。 */
  onceAt: string;
  /** 间隔模式：每隔几小时执行 1 次。 */
  intervalHours: string;
}

export const DEFAULT_FREQUENCY: Frequency = {
  mode: "cycle",
  kind: "daily",
  time: "09:00",
  weekdays: [1],
  monthlyDay: "1",
  month: "1",
  day: "1",
  onceAt: "",
  intervalHours: "2",
};

/** 星期列表 → 「周一、周三」。 */
export function describeWeekdays(days: Weekday[]): string {
  if (days.length === 0) return "无";
  if (days.length === 7) return "每天";
  return [...days]
    .sort((a, b) => a - b)
    .map((d) => WEEKDAY_NAMES[d])
    .join("、");
}

/** 执行频率 → 一句话描述（列表行 / 控件摘要）。 */
export function describeFrequency(f: Frequency): string {
  if (f.mode === "interval") {
    const base = `每 ${f.intervalHours || "—"} 小时执行 1 次`;
    const days = describeWeekdays(f.weekdays);
    return days === "每天" || f.weekdays.length !== 7 ? `${base} · ${days}` : base;
  }
  switch (f.kind) {
    case "once":
      return f.onceAt ? `单次 · ${formatDT(f.onceAt)}` : "单次 · 未设置时间";
    case "daily":
      return `每天 ${f.time || "—"}`;
    case "weekly":
      return `每周${describeWeekdays(f.weekdays)} ${f.time || "—"}`;
    case "biweekly":
      return `双周${describeWeekdays(f.weekdays)} ${f.time || "—"}`;
    case "monthly":
      return `每月 ${f.monthlyDay || "—"} 号 ${f.time || "—"}`;
    case "yearly":
      return `每年 ${f.month || "—"} 月 ${f.day || "—"} 日 ${f.time || "—"}`;
  }
}

/* ===== 有效期 ===== */

export interface Validity {
  /** true = 长期有效；false = 使用 start ~ end 区间。 */
  longTerm: boolean;
  /** 开始 datetime-local 值。 */
  start: string;
  /** 结束 datetime-local 值。 */
  end: string;
}

export const DEFAULT_VALIDITY: Validity = { longTerm: true, start: "", end: "" };

/** "2026-10-10T08:30" → "2026/10/10 08:30"。 */
function formatDT(v: string): string {
  const [date, time] = v.split("T");
  return `${date.replaceAll("-", "/")} ${time || ""}`.trim();
}

/** 有效期 → 一句话描述。 */
export function describeValidity(v: Validity): string {
  if (v.longTerm) return "长期有效";
  if (v.start && v.end) {
    const bad = v.end < v.start;
    return `${formatDT(v.start)} 至 ${formatDT(v.end)}${bad ? "（时间异常）" : ""}`;
  }
  if (v.start) return `${formatDT(v.start)} 起`;
  if (v.end) return `至 ${formatDT(v.end)}`;
  return "未设置有效期";
}

/* ===== 自动化条目 / 表单 ===== */

export interface AutomationItem {
  id: string;
  name: string;
  /** 挂载的提示词。 */
  prompt: string;
  /** 运行所在的工作空间（目录路径）。 */
  workspace: string;
  frequency: Frequency;
  validity: Validity;
  /** 是否在运行；暂停后不再自动触发。 */
  enabled: boolean;
  /** 运行态（idle/running/error，来自后端 Automation.status）。 */
  status?: "idle" | "running" | "error";
  /** 最近一次运行 / 修改的时间文案。 */
  updated: string;
  /** 乐观锁版本号（编辑 / 暂停 / 恢复时随请求回传，防并发覆盖）。 */
  revision?: number;
}

/** 编辑弹层（创建 / 编辑共用）的表单值。 */
export interface AutomationForm {
  name: string;
  prompt: string;
  workspace: string;
  frequency: Frequency;
  validity: Validity;
}

/** 空态页的三条特性（分三行展示）。 */
export const EMPTY_FEATURES: { title: string; desc: string }[] = [
  { title: "定时触发", desc: "到点自动运行，周期可自定义" },
  { title: "条件判断", desc: "满足规则才执行，减少无效动作" },
  { title: "本地运行", desc: "运行在本机，无需联网，数据不出域" },
];