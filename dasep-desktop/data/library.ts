/**
 * 资料库（library）数据与类型 —— 纯数据，无 React。
 *
 * 页面结构：左侧菜单（头部卡片 / 搜索 / 最近·本地产物·我的偏好 / 我的空间·团队空间，
 * 图标+文字）＋ 右侧工作区，两个不同组件。均为框架期本地 mock。
 */

/** 左侧顶层菜单（非空间类）。 */
export type LibZone = "recent" | "local" | "prefs" | "space" | "group";

/** 当前选中的位置：顶层菜单、空间分组（我的空间/团队空间）或某个空间。 */
export interface LibActive {
  zone: LibZone;
  /** zone === "space" 时的空间 id。 */
  spaceId?: string;
  /** zone === "group" 时的分组 id（"mine" / "team"）。 */
  groupId?: string;
}

export interface LibSpace {
  id: string;
  name: string;
  count: number;
}

export interface LibGroup {
  id: "mine" | "team";
  title: string;
  icon: string;
  spaces: LibSpace[];
}

export interface LibKind {
  id: string;
  label: string;
  icon: string;
}

export interface LibItem {
  id: string;
  title: string;
  kind: string;
  /** 所属空间 id（本地产物为 ""）。 */
  spaceId: string;
  /** 我的偏好里收藏的。 */
  prefs?: boolean;
  /** 本地产物（无空间归属的本地资料）。 */
  local?: boolean;
  /** 更新人。 */
  owner: string;
  updated: string;
}

/** 顶层菜单：图标+文字。 */
export const LIB_NAV: { id: Exclude<LibZone, "space" | "group">; title: string; icon: string }[] = [
  { id: "recent", title: "最近", icon: "activity" },
  { id: "local", title: "本地产物", icon: "db" },
  { id: "prefs", title: "我的偏好", icon: "sliders" },
];

export const LIB_GROUPS: LibGroup[] = [
  {
    id: "mine",
    title: "我的空间",
    icon: "user",
    spaces: [
      { id: "s-fin", name: "财务共享", count: 36 },
      { id: "s-sales", name: "销售中心", count: 18 },
      { id: "s-proj", name: "项目知识库", count: 52 },
    ],
  },
  {
    id: "team",
    title: "团队空间",
    icon: "layers",
    spaces: [
      { id: "t-norm", name: "部门规范", count: 24 },
      { id: "t-dict", name: "数据字典", count: 41 },
      { id: "t-admin", name: "行政制度", count: 12 },
    ],
  },
];

export const LIB_KINDS: Record<string, LibKind> = {
  doc: { id: "doc", label: "文档", icon: "filetext" },
  sheet: { id: "sheet", label: "表格", icon: "chart" },
  skill: { id: "skill", label: "技能", icon: "bolt" },
  prompt: { id: "prompt", label: "提示词", icon: "arrow" },
};

export const LIB_ITEMS: LibItem[] = [
  { id: "i1", title: "月度财务对账流程说明", kind: "doc", spaceId: "s-fin", owner: "陈璐", updated: "今天 09:12" },
  { id: "i2", title: "2026 销售目标拆解表", kind: "sheet", spaceId: "s-sales", prefs: true, owner: "王磊", updated: "今天 08:40" },
  { id: "i3", title: "客户异议处理话术", kind: "prompt", spaceId: "s-sales", owner: "赵敏", updated: "昨天 18:22" },
  { id: "i4", title: "报销单据规范 v3", kind: "doc", spaceId: "s-fin", prefs: true, owner: "陈璐", updated: "昨天 15:07" },
  { id: "i5", title: "风险合规审查技能", kind: "skill", spaceId: "s-proj", owner: "李强", updated: "昨天 11:31" },
  { id: "i6", title: "本地合同模板集", kind: "doc", spaceId: "", local: true, owner: "王磊", updated: "3 天前" },
  { id: "i3", title: "客户异议处理话术", kind: "prompt", spaceId: "s-sales", owner: "赵敏", updated: "昨天 18:22" },
  { id: "i4", title: "报销单据规范 v3", kind: "doc", spaceId: "s-fin", prefs: true, owner: "陈璐", updated: "昨天 15:07" },
  { id: "i5", title: "风险合规审查技能", kind: "skill", spaceId: "s-proj", owner: "李强", updated: "昨天 11:31" },
  { id: "i6", title: "本地合同模板集", kind: "doc", spaceId: "", local: true, owner: "王磊", updated: "3 天前" },
  { id: "i7", title: "离线商品库快照", kind: "sheet", spaceId: "", local: true, prefs: true, owner: "赵敏", updated: "3 天前" },
  { id: "i8", title: "部门行为规范手册", kind: "doc", spaceId: "t-norm", owner: "孙悦", updated: "5 天前" },
  { id: "i9", title: "主数据字段字典", kind: "sheet", spaceId: "t-dict", owner: "周航", updated: "上周" },
  { id: "i10", title: "会议室预订注意事项", kind: "doc", spaceId: "t-admin", owner: "孙悦", updated: "上周" },
  { id: "i11", title: "项目周报生成提示词", kind: "prompt", spaceId: "s-proj", prefs: true, owner: "李强", updated: "2 周前" },
  { id: "i12", title: "本地备份策略说明", kind: "doc", spaceId: "", local: true, owner: "周航", updated: "2 周前" },
  { id: "i13", title: "供应商准入核查技能", kind: "skill", spaceId: "t-norm", owner: "孙悦", updated: "3 周前" },
  { id: "i14", title: "季度经营分析口径", kind: "doc", spaceId: "s-sales", owner: "王磊", updated: "1 个月前" },
];

/** 取某空间展示名；找不到返回空串。 */
export function spaceName(id: string): string {
  for (const g of LIB_GROUPS) {
    const s = g.spaces.find((x) => x.id === id);
    if (s) return s.name;
  }
  return "";
}

/** 某空间属于哪个分组（"mine" / "team"）；找不到返回 null。 */
export function groupOfSpace(spaceId: string): string | null {
  for (const g of LIB_GROUPS) {
    if (g.spaces.some((s) => s.id === spaceId)) return g.id;
  }
  return null;
}

/** 取某分组（我的空间/团队空间）展示名；找不到返回空串。 */
export function groupTitle(id: string): string {
  return LIB_GROUPS.find((g) => g.id === id)?.title ?? "";
}

/** 当前选区标题（工作区大标题）。 */
export function libTitle(active: LibActive): string {
  if (active.zone === "space" && active.spaceId) {
    return `${spaceName(active.spaceId)} · 资料`;
  }
  if (active.zone === "group" && active.groupId) {
    return groupTitle(active.groupId) || "资料库";
  }
  return LIB_NAV.find((n) => n.id === active.zone)?.title ?? "资料库";
}

/** 按选区 + 搜索词过滤条目。 */
export function filterItems(active: LibActive, search: string): LibItem[] {
  const kw = search.trim().toLowerCase();
  const list = LIB_ITEMS.filter((it) => {
    if (active.zone === "space") return it.spaceId === active.spaceId;
    if (active.zone === "group") {
      const g = LIB_GROUPS.find((x) => x.id === active.groupId);
      const ids = new Set(g?.spaces.map((s) => s.id) ?? []);
      return it.spaceId !== "" && ids.has(it.spaceId);
    }
    if (active.zone === "recent") return true;
    if (active.zone === "local") return !!it.local;
    if (active.zone === "prefs") return !!it.prefs;
    return true;
  });
  return kw ? list.filter((it) => it.title.toLowerCase().includes(kw)) : list;
}
