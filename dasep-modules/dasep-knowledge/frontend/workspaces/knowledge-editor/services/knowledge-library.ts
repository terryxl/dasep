/**
 * 资料库数据 hook（services）——目录驱动（真实 local 目录），替代 sqlite 种子。
 *
 * 数据流：
 *   - 挂载/刷新时拉 `dirTree`（后端扫 `~/.dasep/storage/knowledge/local`）：
 *     dirs（一级子目录）→「我的空间」下的空间；files（全部文件）→ 条目。
 *   - groups = mine（我的空间：dirs）+ team（团队空间：本地无 → 空）。
 *   - items = DirFileWire → UI（title 去扩展名、kind 推断、updated=mtime 相对、owner=「我」）。
 *   - listFor(active, search) / titleFor(active) 为派生查询。
 *   - create / rename / remove 调目录 RPC 成功后刷新（删除前由 UI 层弹确认）。
 */
import { useCallback, useEffect, useState } from "react";
import { formatRelativeTime } from "@dasep-ai/common";
import { dirOfRel, kindFromName, stripExt, filterItems, libTitle, type LibActive, type LibGroup, type LibItem } from "../data/library";
import { useKnowledgeRpc, type DirFileWire } from "./knowledge.rpc";

/** DirFileWire → UI 条目。 */
function dirFileToItem(f: DirFileWire): LibItem {
  const spaceId = dirOfRel(f.relPath);
  return {
    id: f.relPath,
    name: f.name,
    relPath: f.relPath,
    title: stripExt(f.name),
    kind: kindFromName(f.name),
    spaceId,
    local: spaceId === "",
    owner: "我",
    updated: formatRelativeTime(f.mtime),
    hostPath: f.hostPath,
  };
}

export function useKnowledgeLibrary() {
  const rpc = useKnowledgeRpc();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [groups, setGroups] = useState<LibGroup[]>([]);
  const [items, setItems] = useState<LibItem[]>([]);

  const load = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      const tree = await rpc.dirTree();
      const all = tree.files.map(dirFileToItem);

      // 每空间条目计数（侧栏空间行显示）
      const countBySpace: Record<string, number> = {};
      for (const it of all) {
        if (it.spaceId) countBySpace[it.spaceId] = (countBySpace[it.spaceId] ?? 0) + 1;
      }

      const mineSpaces = tree.dirs.map((d) => ({
        id: d.relPath,
        name: d.name,
        count: countBySpace[d.relPath] ?? 0,
      }));

      setGroups([
        { id: "mine", title: "我的空间", icon: "user", spaces: mineSpaces },
        { id: "team", title: "团队空间", icon: "layers", spaces: [] },
      ]);
      setItems(all);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [rpc]);

  useEffect(() => {
    void load();
  }, [load]);

  const refresh = useCallback(() => void load(), [load]);

  /** 选区 + 搜索 → 右侧列表。 */
  const listFor = useCallback(
    (active: LibActive, search: string) => filterItems(items, groups, active, search),
    [items, groups],
  );

  /** 选区 → 顶部标题。 */
  const titleFor = useCallback((active: LibActive) => libTitle(active, groups), [groups]);

  /** 新建文件/文件夹（目录驱动）。 */
  const create = useCallback(
    async (parentRel: string, name: string, type: "folder" | "doc" | "sheet") => {
      await rpc.dirCreate(parentRel, name, type);
      await load();
    },
    [rpc, load],
  );

  /** 重命名文件/文件夹（目录驱动）。 */
  const rename = useCallback(
    async (relPath: string, isDir: boolean, newName: string) => {
      await rpc.dirRename(relPath, isDir, newName);
      await load();
    },
    [rpc, load],
  );

  /** 删除文件/文件夹（目录驱动；UI 层先弹确认）。 */
  const remove = useCallback(
    async (relPath: string, isDir: boolean) => {
      await rpc.dirRemove(relPath, isDir);
      await load();
    },
    [rpc, load],
  );

  return {
    loading,
    error,
    groups,
    items,
    total: items.length,
    refresh,
    listFor,
    titleFor,
    create,
    rename,
    remove,
  };
}
