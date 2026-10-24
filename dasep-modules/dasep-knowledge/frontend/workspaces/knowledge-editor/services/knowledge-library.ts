/**
 * 资料库数据 hook（services）——RPC 驱动，替代原 mock（data/library.ts 的 LIB_* 已删）。
 *
 * 数据流：
 *   - 挂载/刷新时并行拉 groupList + spaceList + itemListAll（后端全部条目），前端组装。
 *   - groups = 分组（mine/team）→ 空间（含 count），由 groupList+spaceList 组装。
 *   - items = wire → UI（updated 换算相对时间），供选区过滤 / 侧栏计数。
 *   - listFor(active, search) / titleFor(active) 为派生查询。
 *   - rename / remove 调 RPC 成功后刷新。
 */
import { useCallback, useEffect, useState } from "react";
import { formatRelativeTime } from "@dasep-ai/common";
import type { KnowledgeItemWire } from "@dasep-ai/common";
import { filterItems, libTitle, type LibActive, type LibGroup, type LibItem } from "../data/library";
import { useKnowledgeRpc } from "./knowledge.rpc";

/** wire 条目 → UI 条目（updated 换算相对时间）。 */
function wireToItem(w: KnowledgeItemWire): LibItem {
  return {
    id: w.itemId,
    title: w.title,
    kind: w.kind,
    spaceId: w.spaceId,
    local: w.local,
    owner: w.owner,
    updated: formatRelativeTime(w.updated),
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
      const [rawGroups, rawSpaces, allItems] = await Promise.all([
        rpc.groupList(),
        rpc.spaceList(),
        rpc.itemListAll(),
      ]);

      // 每空间条目计数（侧栏空间行显示）
      const countBySpace: Record<string, number> = {};
      for (const it of allItems) {
        if (it.spaceId) countBySpace[it.spaceId] = (countBySpace[it.spaceId] ?? 0) + 1;
      }

      const g: LibGroup[] = rawGroups.map((gr) => ({
        id: gr.groupId,
        title: gr.title,
        icon: gr.icon,
        spaces: rawSpaces
          .filter((s) => s.groupId === gr.groupId)
          .map((s) => ({ id: s.spaceId, name: s.name, count: countBySpace[s.spaceId] ?? 0 })),
      }));

      setGroups(g);
      setItems(allItems.map(wireToItem));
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

  /** 重命名条目：调 RPC 成功后刷新。 */
  const rename = useCallback(
    async (itemId: string, title: string) => {
      await rpc.itemRename(itemId, title);
      await load();
    },
    [rpc, load],
  );

  /** 删除条目：调 RPC 成功后刷新。 */
  const remove = useCallback(
    async (itemId: string) => {
      await rpc.itemRemove(itemId);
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
    rename,
    remove,
  };
}
