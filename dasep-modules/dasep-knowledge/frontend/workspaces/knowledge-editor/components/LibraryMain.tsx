import { useEffect, useState } from "react";
import { ICONS, IconDots, MoreMenu } from '@dasep-ai/component'
import {
  LIB_KINDS,
  type LibActive,
  type LibItem,
} from "../data/library";
import { getDefaultLogger } from "@dasep-ai/common"
import styles from "../library.module.scss";

const log = getDefaultLogger("dasep-ui.library");

/**
 * 知识库 · 右侧工作区（独立组件）。
 *
 * 顶部为长条：靠左显示当前选区标题（由 hook 按真实 groups 派生；空间改名无后端方法，
 * 暂不做持久改名）。主体为居中 80% 宽的表格：表头「名称 / 更新人 / 更新时间」，
 * 行 hover 显示右侧三点，点击弹出「重命名 / 删除」，均走后端 RPC。
 */
export default function LibraryMain({
  active,
  search,
  title,
  list,
  loading,
  error,
  onRename,
  onRemove,
  onUpload,
  uploading,
}: {
  active: LibActive;
  search: string;
  title: string;
  list: LibItem[];
  loading: boolean;
  error: string | null;
  onRename: (itemId: string, title: string) => Promise<void>;
  onRemove: (itemId: string) => Promise<void>;
  /** 手动上传：选择文件 → 落盘 local/ + 摄取 + 写 file_path。 */
  onUpload: () => Promise<void>;
  uploading: boolean;
}) {
  const [menuId, setMenuId] = useState<string | null>(null);
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
  const [editId, setEditId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");

  // 切换选区 / 搜索时复位弹层与行内编辑
  useEffect(() => {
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

  const commitRow = async (id: string) => {
    const v = editDraft.trim();
    if (!v) {
      setEditId(null);
      return;
    }
    try {
      await onRename(id, v);
    } catch (e) {
      log.error("重命名条目失败", { op: "rename", fields: { id, to: v }, err: String(e) });
    }
    setEditId(null);
  };

  const removeRow = async (id: string) => {
    try {
      await onRemove(id);
    } catch (e) {
      log.error("删除条目失败", { op: "delete", fields: { id }, err: String(e) });
    }
  };

  const nameIc =
    active.zone === "recent"
      ? "activity"
      : active.zone === "local"
        ? "db"
        : "folder";

  const emptyText = search.trim() !== "" ? "没有匹配的内容" : "这里还没有内容";

  return (
    <section className={styles.lbMain}>
      {/* 顶部长条：靠左显示当前选区标题；右侧「上传文件」按钮（静态；空间改名后端暂无方法） */}
      <div className={styles.lbTopCard}>
        <div className={styles.lbNameStatic}>
          <span className={styles.lbNameBtnIc}>{ICONS[nameIc]}</span>
          <span className={styles.lbNameText}>{title}</span>
        </div>
        <button
          type="button"
          className={styles.lbUpload}
          disabled={uploading}
          onClick={() => void onUpload()}
        >
          {ICONS["plus"]}
          <span>{uploading ? "上传中…" : "上传文件"}</span>
        </button>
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
                      if (e.key === "Enter") void commitRow(it.id);
                      if (e.key === "Escape") setEditId(null);
                    }}
                    onBlur={() => void commitRow(it.id)}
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
                          void removeRow(it.id);
                        },
                      },
                    ]}
                  />
                )}
              </span>
            </div>
          );
        })}

        {error && list.length === 0 && <div className={styles.lbEmpty}>{error}</div>}
        {!error && list.length === 0 && !loading && <div className={styles.lbEmpty}>{emptyText}</div>}
      </div>
    </section>
  );
}
