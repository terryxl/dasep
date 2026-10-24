import { useState } from "react";
import { getWorkspaceHost } from "@dasep-ai/component";
import styles from "./library.module.scss";
import type { LibActive } from "./data/library";
import { useKnowledgeLibrary } from "./services/knowledge-library";
import { useKnowledgeRpc } from "./services/knowledge.rpc";
import LibrarySidebar from "./components/LibrarySidebar";
import LibraryMain from "./components/LibraryMain";

/**
 * 知识库页面（右侧工作区，非弹窗）。
 *
 * 两栏：左侧是**菜单组件**（LibrarySidebar：头部卡片 / 搜索 / 最近·本地产物 /
 * 我的空间·团队空间，图标+文字），右侧是**工作区组件**（LibraryMain），二者独立。
 * 数据走后端 RPC（useKnowledgeLibrary）：groups/items 来自 groupList+spaceList+itemListAll，
 * 列表与标题由 listFor/titleFor 派生；重命名/删除调 itemRename/itemRemove。
 */
export default function Library() {
  const lib = useKnowledgeLibrary();
  const rpc = useKnowledgeRpc();
  const [uploading, setUploading] = useState(false);
  const [active, setActive] = useState<LibActive>({ zone: "recent" });
  const [search, setSearch] = useState("");
  // 折叠状态：分组 key（"mine"/"team"）与空间 key（空间 id）共用；
  // 默认展开「我的空间」、收起「团队空间」；空间（文件夹）默认展开（未记录 = 展开）。
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() => ({
    mine: false,
    team: true,
  }));

  const onSelect = (a: LibActive) => {
    setActive(a);
    // 选中的分组/空间自动展开
    if (a.zone === "space" && a.spaceId) {
      setCollapsed((c) => ({ ...c, [a.spaceId as string]: false }));
      const group = lib.groups.find((g) => g.spaces.some((s) => s.id === a.spaceId))?.id;
      if (group) setCollapsed((c) => ({ ...c, [group]: false }));
    }
    if (a.zone === "group" && a.groupId) {
      setCollapsed((c) => ({ ...c, [a.groupId as string]: false }));
    }
  };

  const list = lib.listFor(active, search);
  const title = lib.titleFor(active);

  /** 手动上传：选本地文件（绝对路径）→ 逐个落盘 local/ + 摄取 + 写 file_path → 刷新列表。 */
  const onUpload = async (): Promise<void> => {
    if (uploading) return;
    const paths = await getWorkspaceHost().pickFilesPaths();
    if (!paths || paths.length === 0) return;
    setUploading(true);
    try {
      for (const p of paths) await rpc.importFile(p);
      await lib.refresh();
    } catch (e) {
      console.error("[dasep-ui.library] 上传落盘失败", e);
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className={styles.library}>
      <LibrarySidebar
        active={active}
        onSelect={onSelect}
        search={search}
        onSearch={setSearch}
        collapsed={collapsed}
        onToggle={(g) => setCollapsed((c) => ({ ...c, [g]: !c[g] }))}
        groups={lib.groups}
        items={lib.items}
        total={lib.total}
        loading={lib.loading}
      />
      <LibraryMain
        active={active}
        search={search}
        title={title}
        list={list}
        loading={lib.loading}
        error={lib.error}
        onRename={lib.rename}
        onRemove={lib.remove}
        onUpload={onUpload}
        uploading={uploading}
      />
    </div>
  );
}
