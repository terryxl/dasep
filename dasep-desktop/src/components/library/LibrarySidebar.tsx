import { useRef, useState } from "react";
import { ICONS, IconDots } from "dasep-component"
import Toggle from "../setting/Toggle";
import { useAnchoredPopup } from "dasep-component"
import { useAutoScrollbar } from "../../hooks/useAutoScrollbar";
import { getDefaultLogger } from "dasep-common"
import {
  LIB_GROUPS,
  LIB_ITEMS,
  LIB_KINDS,
  LIB_NAV,
  type LibActive,
} from "../../../data/library";
import shell from "dasep-component/src/styles/layout.module.scss"
import styles from "../../styles/library.module.scss";

const log = getDefaultLogger("dasep-ui.library");

interface SideMenuItem {
  id: string;
  icon: string;
  label: string;
  sub?: boolean;
  danger?: boolean;
}

/** 空间分组（我的空间/团队空间）三个点菜单项。 */
const SPACE_MENU: SideMenuItem[] = [
  { id: "md", icon: "filetext", label: "新建文档 (.md)" },
  { id: "sheet", icon: "chart", label: "新建表格 (.md)" },
  { id: "folder", icon: "folderplus", label: "新建文件夹" },
  { id: "upload", icon: "download", label: "上传与导入", sub: true },
  { id: "link", icon: "link", label: "添加连接" },
];

/** 子文件夹（下级目录）三个点菜单项。 */
const FOLDER_MENU: SideMenuItem[] = [
  { id: "rename", icon: "pencil", label: "重命名" },
  { id: "md", icon: "filetext", label: "新建文档" },
  { id: "sheet", icon: "chart", label: "新建表格" },
  { id: "folder", icon: "folderplus", label: "新建文件夹" },
  { id: "upload", icon: "download", label: "上传与导入", sub: true },
  { id: "link", icon: "link", label: "添加连接" },
  { id: "toTask", icon: "plus", label: "添加到任务" },
  { id: "delete", icon: "trash", label: "删除", danger: true },
];

/** 子文件行三个点菜单项。 */
const FILE_MENU: SideMenuItem[] = [
  { id: "rename", icon: "pencil", label: "重命名" },
  { id: "toTask", icon: "plus", label: "添加到任务" },
  { id: "delete", icon: "trash", label: "删除", danger: true },
];

/** 「上传与导入」hover 弹出的子菜单。 */
const UPLOAD_SUB: { id: string; icon: string; label: string }[] = [
  { id: "file", icon: "filetext", label: "上传文件" },
  { id: "dir", icon: "folder", label: "上传文件夹" },
];

/**
 * 侧栏行的三个点 → 左下弹出层（sess-menu / sess-menu-item 样式，与工作空间行一致）。
 * `items` 里的 `sub` 项 hover 弹出「上传与导入」子菜单；`danger` 项红字。
 */
function SideDotsMenu({
  items,
  scope,
  label,
  width,
}: {
  items: SideMenuItem[];
  scope: "group" | "folder" | "file";
  label: string;
  width: number;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [sub, setSub] = useState(false); // 上传与导入 子菜单（hover）
  const { popupRef, popupStyle } = useAnchoredPopup(
    open,
    ref,
    () => setOpen(false),
    { dir: "down", align: "right" },
  );

  const act = (op: string) => {
    setOpen(false);
    setSub(false);
    log.debug("侧栏菜单", {
      op,
      where: "components/library/LibrarySidebar.tsx#sideMenu",
      fields: { scope, label },
    });
  };

  return (
    <>
      <button
        ref={ref}
        type="button"
        className={styles.lbDots}
        aria-label={`${label} 菜单`}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <IconDots />
      </button>
      {open && (
        <div
          ref={popupRef}
          className={shell.sessMenu}
          style={{ width, ...popupStyle }}
          role="menu"
          aria-label={`${label} 菜单`}
        >
          {items.map((it) => (
            <div
              key={it.id}
              role="menuitem"
              className={[
                shell.sessMenuItem,
                styles.lbMenuRow,
                it.danger ? shell.danger : "",
              ]
                .filter(Boolean)
                .join(" ")}
              onClick={() => act(it.id)}
              onMouseEnter={() => {
                if (it.sub) setSub(true);
              }}
              onMouseLeave={() => {
                if (it.sub) setSub(false);
              }}
            >
              {ICONS[it.icon]}
              <span className={styles.lbMenuLabel}>{it.label}</span>
              {it.sub && <span className={styles.lbMenuGo}>{ICONS["arrow"]}</span>}
              {it.sub && sub && (
                <div className={styles.lbSub}>
                  {UPLOAD_SUB.map((s) => (
                    <div
                      key={s.id}
                      role="menuitem"
                      className={shell.sessMenuItem}
                      onClick={(e) => {
                        e.stopPropagation();
                        act(s.id);
                      }}
                    >
                      {ICONS[s.icon]}
                      <span className={styles.lbMenuLabel}>{s.label}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </>
  );
}

/**
 * 资料库 · 左菜单（独立组件）。
 *
 * 结构：头部卡片 → 搜索 → 最近 / 本地产物 / 我的偏好（图标+文字）→
 * 我的空间 / 团队空间（可展开，展开显示空间列表）。
 */
export default function LibrarySidebar({
  active,
  onSelect,
  search,
  onSearch,
  collapsed,
  onToggle,
}: {
  active: LibActive;
  onSelect: (a: LibActive) => void;
  search: string;
  onSearch: (v: string) => void;
  collapsed: Record<string, boolean>;
  onToggle: (group: string) => void;
}) {
  // 「我的偏好」三个点 → 左下弹出层：自动收集 / 启用·禁用 两个图文开关
  const dotsRef = useRef<HTMLButtonElement>(null);
  const [dotsOpen, setDotsOpen] = useState(false);
  const [autoCollect, setAutoCollect] = useState(true);
  const [prefsEnabled, setPrefsEnabled] = useState(true);
  const { popupRef, popupStyle } = useAnchoredPopup(
    dotsOpen,
    dotsRef,
    () => setDotsOpen(false),
    { dir: "down", align: "right" },
  );
  const sbRef = useAutoScrollbar<HTMLDivElement>();

  return (
    <aside className={`${styles.lbSide} ${styles.lbSideFix}`}>
      <div className={styles.lbSideTop}>
        {/* 头部卡片 */}
        <div className={styles.lbHero}>
          <span className={styles.lbHeroIc}>{ICONS["book"]}</span>
          <span className={styles.lbHeroMain}>
            <span className={styles.lbHeroTitle}>资料库</span>
            <span className={styles.lbHeroSub}>共 {LIB_ITEMS.length} 项 · 本地运行</span>
          </span>
        </div>

        {/* 搜索 */}
        <label className={styles.lbSearch}>
          {ICONS["search"]}
          <input
            value={search}
            placeholder="搜索资料库"
            onChange={(e) => onSearch(e.target.value)}
          />
          {search !== "" && (
            <button
              type="button"
              className={styles.lbSearchClear}
              aria-label="清空"
              onClick={() => onSearch("")}
            >
              {ICONS["x"]}
            </button>
          )}
        </label>
      </div>

      {/* 顶层菜单 + 空间分组（仅此区域滚动） */}
      <div className={styles.lbTreeScroll} ref={sbRef}>
      {/* 顶层菜单：最近 / 本地产物 / 我的偏好 */}
      <div className={styles.lbNav}>
        {LIB_NAV.map((n) => {
          const on = active.zone === n.id;
          const inner = (
            <>
              <span className={styles.lbNavIc}>{ICONS[n.icon]}</span>
              <span className={styles.lbNavText}>{n.title}</span>
            </>
          );
          if (n.id === "prefs") {
            return (
              <div
                key={n.id}
                className={on ? `${styles.lbPrefRow} ${styles.lbNavItemOn}` : styles.lbPrefRow}
              >
                <button
                  type="button"
                  className={styles.lbPrefSel}
                  onClick={() => onSelect({ zone: n.id })}
                >
                  {inner}
                </button>
                <button
                  ref={dotsRef}
                  type="button"
                  className={`${styles.lbDots} ${styles.lbDotsVisible}`}
                  aria-label="偏好设置"
                  aria-expanded={dotsOpen}
                  onClick={() => setDotsOpen((v) => !v)}
                >
                  <IconDots />
                </button>
                {dotsOpen && (
                  <div
                    ref={popupRef}
                    className={shell.sessMenu}
                    style={{ width: 208, ...popupStyle }}
                    role="dialog"
                    aria-label="偏好设置"
                  >
                    <div className={shell.sessMenuItem}>
                      {ICONS["refresh"]}
                      <span className={styles.lbMenuLabel}>自动收集</span>
                      <Toggle on={autoCollect} onChange={setAutoCollect} />
                    </div>
                    <div className={shell.sessMenuItem}>
                      {ICONS["shield"]}
                      <span className={styles.lbMenuLabel}>启用 / 禁用</span>
                      <Toggle on={prefsEnabled} onChange={setPrefsEnabled} />
                    </div>
                  </div>
                )}
              </div>
            );
          }
          return (
            <button
              key={n.id}
              type="button"
              className={on ? `${styles.lbNavItem} ${styles.lbNavItemOn}` : styles.lbNavItem}
              onClick={() => onSelect({ zone: n.id })}
            >
              {inner}
            </button>
          );
        })}
      </div>

      {/* 空间分组：我的空间 / 团队空间（点标题=选中并展开，箭头=收起；行无选中背景） */}
      {LIB_GROUPS.map((g) => {
        const col = collapsed[g.id] ?? false;
        const on = active.zone === "group" && active.groupId === g.id;
        return (
          <div key={g.id} className={styles.lbGroup}>
            <div
              className={[
                styles.lbGroupRow,
                col ? styles.lbGroupCol : "",
                on ? styles.lbGroupOn : "",
              ]
                .filter(Boolean)
                .join(" ")}
            >
              <button
                type="button"
                className={styles.lbGroupToggle}
                onClick={() => onSelect({ zone: "group", groupId: g.id })}
              >
                <span className={styles.lbNavIc}>{ICONS[g.icon]}</span>
                <span className={styles.lbNavText} title={g.title}>
                  {g.title}
                </span>
              </button>
              <SideDotsMenu items={SPACE_MENU} scope="group" label={g.title} width={160} />
              <button
                type="button"
                className={styles.lbGroupCaretBtn}
                aria-label={col ? "展开" : "折叠"}
                onClick={() => onToggle(g.id)}
              >
                <span className={styles.lbGroupCaret}>{ICONS["down"]}</span>
              </button>
            </div>
            {!col && (
              <div className={styles.lbGroupBody}>
                {g.spaces.map((s) => {
                  const sCol = collapsed[s.id] ?? false;
                  const on = active.zone === "space" && active.spaceId === s.id;
                  const files = LIB_ITEMS.filter((it) => it.spaceId === s.id);
                  return (
                    <div key={s.id} className={styles.lbSpaceBox}>
                      <div
                        className={[
                          styles.lbSpaceRow,
                          sCol ? styles.lbSpaceCol : "",
                          on ? styles.lbSpaceOn : "",
                        ]
                          .filter(Boolean)
                          .join(" ")}
                      >
                        <button
                          type="button"
                          className={styles.lbSpaceSel}
                          onClick={() => onSelect({ zone: "space", spaceId: s.id })}
                        >
                          <span className={styles.lbSpaceIc}>{ICONS["folder"]}</span>
                          <span className={styles.lbSpaceName} title={s.name}>
                            {s.name}
                          </span>
                        </button>
                        <SideDotsMenu items={FOLDER_MENU} scope="folder" label={s.name} width={180} />
                        <button
                          type="button"
                          className={styles.lbSpaceCaretBtn}
                          aria-label={sCol ? "展开" : "折叠"}
                          onClick={() => onToggle(s.id)}
                        >
                          <span className={styles.lbSpaceCaret}>{ICONS["down"]}</span>
                        </button>
                      </div>
                      {!sCol && files.length > 0 && (
                        <div className={styles.lbSpaceBody}>
                          {files.map((it) => {
                            const kind = LIB_KINDS[it.kind];
                            return (
                              <div key={it.id} className={styles.lbSpaceFile}>
                                <span className={styles.lbSpaceFileIc}>
                                  {ICONS[kind?.icon ?? "filetext"]}
                                </span>
                                <span className={styles.lbSpaceFileName} title={it.title}>
                                  {it.title}
                                </span>
                                <SideDotsMenu items={FILE_MENU} scope="file" label={it.title} width={160} />
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        );
      })}
      </div>
    </aside>
  );
}