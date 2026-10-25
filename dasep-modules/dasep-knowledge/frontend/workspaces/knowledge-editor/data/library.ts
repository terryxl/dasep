/**
 * 知识库（library）UI 类型与纯函数 —— 无数据、无 React。
 *
 * 数据来自 RPC（services/knowledge-library.ts 的 useKnowledgeLibrary，经
 * dasep-common 领域契约）。本文件只保留 UI 形状类型 + 静态菜单/图标 + 纯函数，
 * 不再持有 mock 数据数组（原 LIB_GROUPS / LIB_ITEMS 已随接线删除）。
 */

/** 左侧顶层菜单（非空间类）。 */
export type LibZone = "recent" | "local" | "space" | "group";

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

/** UI 条目（目录驱动：真实 local 目录文件；updated 为相对时间文案）。 */
export interface LibItem {
  /** 相对 local 根（POSIX '/'），如 "财务资料/月度对账流程.md"（唯一键）。 */
  id: string;
  /** 文件名（含扩展名）。 */
  name: string;
  /** 相对 local 根（= id）。 */
  relPath: string;
  /** 展示标题（去扩展名）。 */
  title: string;
  kind: string;
  /** 所属子目录（relPath 的目录部分；根下为空串）。 */
  spaceId: string;
  /** 本地产物（根下文件，无空间归属）。 */
  local?: boolean;
  /** 更新人（本地单机统一为「我」）。 */
  owner: string;
  /** 相对时间文案（由文件 mtime 换算）。 */
  updated: string;
  /** 宿主机绝对路径（「添加到任务」→ 聊天输入框附件引用用）。 */
  hostPath: string;
}

/** 顶层菜单：图标+文字。 */
export const LIB_NAV: { id: Exclude<LibZone, "space" | "group">; title: string; icon: string }[] = [
  { id: "recent", title: "最近", icon: "activity" },
  { id: "local", title: "本地产物", icon: "db" },
];

export const LIB_KINDS: Record<string, LibKind> = {
  doc: { id: "doc", label: "文档", icon: "filetext" },
  sheet: { id: "sheet", label: "表格", icon: "chart" },
  skill: { id: "skill", label: "技能", icon: "bolt" },
  prompt: { id: "prompt", label: "提示词", icon: "arrow" },
};

/** 扩展名 → 类型推断（与后端 knowledge-dir 的 kindOf 对齐）。 */
const EXT_TO_KIND: Record<string, string> = {
  ".md": "doc", ".mdx": "doc", ".txt": "doc", ".markdown": "doc",
  ".csv": "sheet", ".tsv": "sheet", ".xlsx": "sheet", ".xls": "sheet",
  ".skill": "skill",
  ".prompt": "prompt", ".json": "doc",
};

/** 由文件名推断类型。 */
export function kindFromName(name: string): string {
  const i = name.lastIndexOf(".");
  if (i <= 0) return "doc";
  return EXT_TO_KIND[name.slice(i).toLowerCase()] ?? "doc";
}

/** 去扩展名 → 展示标题（保留内部点，只去最后一个扩展名）。 */
export function stripExt(name: string): string {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(0, i) : name;
}

/** 由 relPath 取所属目录（POSIX）；根下文件返回空串。 */
export function dirOfRel(relPath: string): string {
  const i = relPath.lastIndexOf("/");
  return i > 0 ? relPath.slice(0, i) : "";
}

/** 取某空间展示名（在 groups 里找）；找不到返回空串。 */
export function spaceName(id: string, groups: LibGroup[]): string {
  for (const g of groups) {
    const s = g.spaces.find((x) => x.id === id);
    if (s) return s.name;
  }
  return "";
}

/** 某空间属于哪个分组（"mine" / "team"）；找不到返回 null。 */
export function groupOfSpace(spaceId: string, groups: LibGroup[]): string | null {
  for (const g of groups) {
    if (g.spaces.some((s) => s.id === spaceId)) return g.id;
  }
  return null;
}

/** 取某分组（我的空间/团队空间）展示名；找不到返回空串。 */
export function groupTitle(id: string, groups: LibGroup[]): string {
  return groups.find((g) => g.id === id)?.title ?? "";
}

/** 当前选区标题（工作区大标题）。 */
export function libTitle(active: LibActive, groups: LibGroup[]): string {
  if (active.zone === "space" && active.spaceId) {
    return `${spaceName(active.spaceId, groups)} · 资料`;
  }
  if (active.zone === "group" && active.groupId) {
    return groupTitle(active.groupId, groups) || "知识库";
  }
  return LIB_NAV.find((n) => n.id === active.zone)?.title ?? "知识库";
}

/** 按选区 + 搜索词过滤条目。 */
export function filterItems(items: LibItem[], groups: LibGroup[], active: LibActive, search: string): LibItem[] {
  const kw = search.trim().toLowerCase();
  const list = items.filter((it) => {
    if (active.zone === "space") return it.spaceId === active.spaceId;
    if (active.zone === "group") {
      const g = groups.find((x) => x.id === active.groupId);
      const ids = new Set(g?.spaces.map((s) => s.id) ?? []);
      return it.spaceId !== "" && ids.has(it.spaceId);
    }
    if (active.zone === "recent") return true;
    if (active.zone === "local") return !!it.local;
    return true;
  });
  return kw ? list.filter((it) => it.title.toLowerCase().includes(kw)) : list;
}
