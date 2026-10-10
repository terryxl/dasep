import { useEffect, useState } from "react";
import shell from "../../styles/layout.module.scss";
import styles from "../../styles/library.module.scss";
import { REFLECT_SYSTEMS, type RfActive } from "../../../data/reflect";
import ReflectSidebar from "../../components/reflect/ReflectSidebar";
import ReflectMain from "../../components/reflect/ReflectMain";

/** 收起状态表：展开第一级（业务系统），模块与叶子默认收起。 */
function defaultCollapsed(expandAll: boolean): Record<string, boolean> {
  const c: Record<string, boolean> = {};
  for (const sys of REFLECT_SYSTEMS) {
    c[sys.id] = false;
    for (const mod of sys.modules ?? []) c[mod.id] = expandAll ? false : true;
  }
  return c;
}

/**
 * 全域数映页面（右侧工作区，非弹窗）。
 *
 * 两栏：左侧是菜单组件（ReflectSidebar：头部卡片 / 搜索 / 业务系统 → 业务模块 → 业务 三级树），
 * 右侧是工作区组件（ReflectMain）。视觉与「资料库」页面保持一致。
 */
export default function Reflect() {
  const [active, setActive] = useState<RfActive>({});
  const [search, setSearch] = useState("");
  // 默认展开第一级（业务系统），模块与叶子默认收起
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() => defaultCollapsed(false));

  // 搜索时展开全部（让命中可见）；清空搜索后恢复默认。展开后仍可手动折叠。
  useEffect(() => {
    setCollapsed(defaultCollapsed(search.trim() !== ""));
  }, [search]);

  const onSelect = (a: RfActive) => setActive(a);

  return (
    <div className={`${shell.page} ${styles.library}`}>
      <ReflectSidebar
        active={active}
        onSelect={onSelect}
        search={search}
        onSearch={setSearch}
        collapsed={collapsed}
        onToggle={(id) => setCollapsed((c) => ({ ...c, [id]: !c[id] }))}
      />
      <ReflectMain active={active} />
    </div>
  );
}
