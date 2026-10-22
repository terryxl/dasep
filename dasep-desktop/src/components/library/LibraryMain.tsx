import { useEffect, useRef, useState } from "react";
import { ICONS, IconDots } from "dasep-component"
import MoreMenu from "../MoreMenu";
import {
  LIB_KINDS,
  filterItems,
  libTitle,
  type LibActive,
  type LibItem,
} from "../../../data/library";
import { getDefaultLogger } from "dasep-common"
import styles from "../../styles/library.module.scss";

const log = getDefaultLogger("dasep-ui.library");

/**
 * 资料库 · 右侧工作区（独立组件）。
 *
 * 顶部为长条：靠左显示文件名/文件夹名（点击变为输入框可改名字），下方一条分隔线。
 * 主体为居中 80% 宽的表格：表头「名称 / 更新人 / 更新时间」，行 hover 显示右侧三点，
 * 点击弹出「重命名 / 删除」。
 */
export default function LibraryMain({
  active,
  search,
}: {
  active: LibActive;
  search: string;
}) {
  // 顶部卡片名称：可点击进入修改（重命名当前文件夹）
  const [name, setName] = useState(() => libTitle(active));
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const cancelRef = useRef(false);

  // 列表（支持重命名 / 删除）
  const [list, setList] = useState<LibItem[]>(() => filterItems(active, search));
  const [menuId, setMenuId] = useState<string | null>(null);
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
  const [editId, setEditId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");

  // 切换选区 / 搜索时同步标题与列表
  useEffect(() => {
    setName(libTitle(active));
    setEditing(false);
    setList(filterItems(active, search));
    setMenuId(null);
    setEditId(null);
  }, [active.zone, active.spaceId, active.groupId, search]);

  // 点击行外关闭「…」弹层
  useEffect(() => {
    if (!menuId) return;
    const onDoc = () => setMenuId(null);
    document.addEventListener("click", onDoc);
    return () => document.removeEventListener("click", onDoc);
  }, [menuId]);

  // 仅空间级（文件夹）可改名；顶层（最近/本地产物/我的偏好/我的空间/团队空间）不让改
  const canRename = active.zone === "space" && !!active.spaceId;

  const commit = () => {
    if (!canRename) {
      setEditing(false);
      return;
    }
    if (cancelRef.current) {
      cancelRef.current = false;
      setEditing(false);
      return;
    }
    const v = draft.trim();
    if (v) {
      setName(v);
      log.debug("重命名资料", {
        op: "rename",
        where: "components/library/LibraryMain.tsx#rename",
        fields: { from: name, to: v, zone: active.zone, spaceId: active.spaceId ?? "" },
      });
    }
    setEditing(false);
  };

  const commitRow = (id: string) => {
    const v = editDraft.trim();
    if (v) {
      setList((l) => l.map((x) => (x.id === id ? { ...x, title: v } : x)));
      log.debug("重命名条目", {
        op: "rename",
        where: "components/library/LibraryMain.tsx#renameRow",
        fields: { id, to: v },
      });
    }
    setEditId(null);
  };

  const removeRow = (id: string) => {
    setList((l) => l.filter((x) => x.id !== id));
    log.debug("删除条目", {
      op: "delete",
      where: "components/library/LibraryMain.tsx#deleteRow",
      fields: { id },
    });
  };

  const nameIc =
    active.zone === "recent"
      ? "activity"
      : active.zone === "local"
        ? "db"
        : active.zone === "prefs"
          ? "sliders"
          : "folder";

  const emptyText = search.trim() !== "" ? "没有匹配的内容" : "这里还没有内容";

  return (
    <section className={styles.lbMain}>
      {/* 顶部长条：靠左文件名 / 文件夹名；仅空间级可点击改名，一级（最近/本地产物/我的偏好/我的空间/团队空间）不让改 */}
      <div className={styles.lbTopCard}>
        {!canRename ? (
          <div className={styles.lbNameStatic}>
            <span className={styles.lbNameBtnIc}>{ICONS[nameIc]}</span>
            <span className={styles.lbNameText}>{name}</span>
          </div>
        ) : editing ? (
          <input
            className={styles.lbNameInput}
            value={draft}
            autoFocus
            spellCheck={false}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") commit();
              if (e.key === "Escape") {
                cancelRef.current = true;
                setEditing(false);
              }
            }}
            onBlur={commit}
          />
        ) : (
          <button
            type="button"
            className={styles.lbNameBtn}
            title="点击重命名"
            onClick={() => {
              cancelRef.current = false;
              setDraft(name);
              setEditing(true);
            }}
          >
            <span className={styles.lbNameBtnIc}>{ICONS[nameIc]}</span>
            <span className={styles.lbNameText}>{name}</span>
            <span className={styles.lbNamePencil}>{ICONS["pencil"]}</span>
          </button>
        )}
      </div>

      {/* 居中 80% 表格 */}
      <div className={styles.lbTableView}>
        <div className={styles.lbTableHead}>
          <span>名称</span>
          <span>更新人</span>
          <span>更新时间</span>
          <span />
        </div>

        {list.map((it) => {
          const kind = LIB_KINDS[it.kind];
          return (
            <div className={styles.lbRow} key={it.id}>
              <span className={styles.lbRowName}>
                <span className={styles.lbRowIc}>{ICONS[kind?.icon ?? "filetext"]}</span>
                {editId === it.id ? (
                  <input
                    className={styles.lbRowInput}
                    value={editDraft}
                    autoFocus
                    spellCheck={false}
                    onChange={(e) => setEditDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") commitRow(it.id);
                      if (e.key === "Escape") setEditId(null);
                    }}
                    onBlur={() => commitRow(it.id)}
                  />
                ) : (
                  <span className={styles.lbRowTitle} title={it.title}>
                    {it.title}
                  </span>
                )}
              </span>
              <span className={styles.lbCell}>{it.owner}</span>
              <span className={styles.lbCell}>{it.updated}</span>
              <span className={styles.lbCellAct}>
                <button
                  type="button"
                  className={styles.lbRowDots}
                  title="更多操作"
                  aria-label="更多操作"
                  aria-expanded={menuId === it.id}
                  onClick={(e) => {
                    e.stopPropagation();
                    setMenuAnchor(e.currentTarget);
                    setMenuId(menuId === it.id ? null : it.id);
                  }}
                >
                  <IconDots />
                </button>
                {menuId === it.id && (
                  <MoreMenu
                    anchor={menuAnchor}
                    items={[
                      {
                        key: "rename",
                        label: "重命名",
                        icon: ICONS["pencil"],
                        onClick: () => {
                          setMenuId(null);
                          setEditDraft(it.title);
                          setEditId(it.id);
                        },
                      },
                      {
                        key: "toTask",
                        label: "添加到任务",
                        icon: ICONS["plus"],
                        onClick: () => {
                          setMenuId(null);
                          log.debug("添加到任务", {
                            op: "add",
                            where: "components/library/LibraryMain.tsx#toTask",
                            fields: { id: it.id, title: it.title },
                          });
                        },
                      },
                      {
                        key: "delete",
                        label: "删除",
                        icon: ICONS["trash"],
                        danger: true,
                        onClick: () => {
                          setMenuId(null);
                          removeRow(it.id);
                        },
                      },
                    ]}
                  />
                )}
              </span>
            </div>
          );
        })}

        {list.length === 0 && <div className={styles.lbEmpty}>{emptyText}</div>}
      </div>
    </section>
  );
}