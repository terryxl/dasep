import { useState } from "react";
import shell from "../../styles/layout.module.scss";
import styles from "../../styles/library.module.scss";
import {
  LIB_GROUPS,
  groupOfSpace,
  type LibActive,
} from "../../components/library/library.data";
import LibrarySidebar from "../../components/library/LibrarySidebar";
import LibraryMain from "../../components/library/LibraryMain";

/**
 * 资料库页面（右侧工作区，非弹窗）。
 *
 * 两栏：左侧是**菜单组件**（LibrarySidebar：头部卡片 / 搜索 / 最近·本地产物·我的偏好 /
 * 我的空间·团队空间，图标+文字），右侧是**工作区组件**（LibraryMain），二者独立。
 * 通过左侧菜单「资料库」进入。
 */
export default function Library() {
  const [active, setActive] = useState<LibActive>({ zone: "recent" });
  const [search, setSearch] = useState("");
  // 折叠状态：分组 key（"mine"/"team"）与空间 key（空间 id）共用；
  // 默认展开「我的空间」、收起「团队空间」，空间（文件夹）默认全展开、下层可见
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() => {
    const c: Record<string, boolean> = { mine: false, team: true };
    for (const g of LIB_GROUPS) for (const s of g.spaces) c[s.id] = false;
    return c;
  });

  const onSelect = (a: LibActive) => {
    setActive(a);
    // 选中的分组/空间自动展开
    if (a.zone === "space" && a.spaceId) {
      setCollapsed((c) => ({ ...c, [a.spaceId as string]: false }));
      const group = groupOfSpace(a.spaceId);
      if (group) setCollapsed((c) => ({ ...c, [group]: false }));
    }
    if (a.zone === "group" && a.groupId) {
      setCollapsed((c) => ({ ...c, [a.groupId as string]: false }));
    }
  };

  return (
    <div className={`${shell.page} ${styles.library}`}>
      <LibrarySidebar
        active={active}
        onSelect={onSelect}
        search={search}
        onSearch={setSearch}
        collapsed={collapsed}
        onToggle={(g) => setCollapsed((c) => ({ ...c, [g]: !c[g] }))}
      />
      <LibraryMain active={active} search={search} />
    </div>
  );
}