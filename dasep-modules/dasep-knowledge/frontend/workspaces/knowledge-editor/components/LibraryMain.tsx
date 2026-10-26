import { useEffect, useRef, useState, type DragEvent } from "react";
import { ICONS, IconDots, MoreMenu, ConfirmDialog, openChatWithAttachment, toast } from '@dasep-ai/component'
import { useKnowledgeRpc } from "../services/knowledge.rpc";
import {
  LIB_KINDS,
  type LibActive,
  type LibItem,
} from "../data/library";
import { getDefaultLogger } from "@dasep-ai/common"
import styles from "../library.module.scss";

const log = getDefaultLogger("dasep-ui.library");

/** 仅响应文件拖拽（拖文字 / 链接不处理，与聊天输入框 ChatDropZone 同款判断）。 */
function dragHasFiles(e: DragEvent): boolean {
  return Array.from(e.dataTransfer?.types ?? []).includes("Files");
}

/**
 * 知识库 · 右侧工作区（独立组件）。
 *
 * 顶部为长条：靠左显示当前选区标题；右侧「上传文件」按钮。
 * 主体为居中 80% 宽的表格：表头「名称 / 更新人 / 更新时间」，
 * 行 hover 显示右侧三点，点击弹出「重命名 / 删除」（重命名行内编辑，
 * 删除先弹 ConfirmDialog 二次确认），均作用于真实 local 目录文件。
 *
 * 点击**文件标题** → 用系统默认程序打开本地文件（RPC dirOpenExternal）。
 * 当前不支持在线编辑（编辑功能已移除）。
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
  onRefresh,
  onDropFiles,
}: {
  active: LibActive;
  search: string;
  title: string;
  list: LibItem[];
  loading: boolean;
  error: string | null;
  /** 重命名文件（目录驱动）：relPath + 新名（无扩展名由后端补回原扩展名）。 */
  onRename: (relPath: string, title: string) => Promise<void>;
  /** 删除文件（目录驱动）。 */
  onRemove: (relPath: string) => Promise<void>;
  /** 手动上传：选择文件 → 复制进 local/ + 摄取。 */
  onUpload: () => Promise<void>;
  uploading: boolean;
  /** 保存后刷新列表（更新 mtime 等）。 */
  onRefresh?: () => void;
  /** 拖拽落盘：files 拷入 targetRel（相对 local 根的目录；"" = 根目录）。 */
  onDropFiles: (files: File[], targetRel: string) => Promise<void>;
}) {
  const rpc = useKnowledgeRpc();
  const [menuId, setMenuId] = useState<string | null>(null);
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
  const [editId, setEditId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [confirm, setConfirm] = useState<{ label: string; onOk: () => void } | null>(null);
  // 拖拽高亮：dragenter/dragleave 在子元素间进出会抖动，用计数器稳定开关。
  const [dragOver, setDragOver] = useState(false);
  const dragDepth = useRef(0);
  // 兜底：拖拽在窗口外结束 / 窗口失焦时复位高亮（与聊天 ChatDropZone 同款）。
  useEffect(() => {
    if (!dragOver) return;
    const reset = () => {
      dragDepth.current = 0;
      setDragOver(false);
    };
    window.addEventListener("dragend", reset);
    window.addEventListener("blur", reset);
    return () => {
      window.removeEventListener("dragend", reset);
      window.removeEventListener("blur", reset);
    };
  }, [dragOver]);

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

  const commitRow = async (it: LibItem) => {
    const v = editDraft.trim();
    if (!v) {
      setEditId(null);
      return;
    }
    try {
      await onRename(it.relPath, v);
    } catch (e) {
      log.error("重命名文件失败", { op: "rename", fields: { relPath: it.relPath, to: v }, err: String(e) });
    }
    setEditId(null);
  };

  const requestRemove = (it: LibItem) => {
    setConfirm({
      label: it.title,
      onOk: async () => {
        try {
          await onRemove(it.relPath);
          setConfirm(null);
        } catch (e) {
          log.error("删除文件失败", { op: "delete", fields: { relPath: it.relPath }, err: String(e) });
        }
      },
    });
  };

  /** 用系统默认程序打开本地文件。 */
  const openExternal = async (it: LibItem) => {
    try {
      await rpc.dirOpenExternal(it.relPath);
    } catch (e) {
      log.error("系统打开文件失败", { op: "openExternal", fields: { relPath: it.relPath }, err: String(e) });
      toast("打开文件失败", { kind: "error" });
    }
  };

  /** 在系统文件管理器中定位该文件。 */
  const revealInFolder = async (it: LibItem) => {
    try {
      await rpc.dirRevealInFolder(it.relPath);
    } catch (e) {
      log.error("打开所在文件夹失败", { op: "revealInFolder", fields: { relPath: it.relPath }, err: String(e) });
      toast("打开所在文件夹失败", { kind: "error" });
    }
  };

  /** 添加到聊天 = 把该文件作为附件引用带进聊天输入框（不上传，路径进提示词）。 */
  const addToChat = (it: LibItem) => {
    openChatWithAttachment({ name: it.name, hostPath: it.hostPath });
  };

  const nameIc =
    active.zone === "recent"
      ? "activity"
      : active.zone === "local"
        ? "db"
        : "folder";

  const emptyText = search.trim() !== "" ? "没有匹配的内容" : "这里还没有内容";

  return (
    <section
      className={dragOver ? `${styles.lbMain} ${styles.lbDropOver}` : styles.lbMain}
      onDragEnter={(e) => {
        if (!dragHasFiles(e)) return;
        e.preventDefault();
        dragDepth.current += 1;
        setDragOver(true);
      }}
      onDragOver={(e) => {
        if (!dragHasFiles(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
      }}
      onDragLeave={(e) => {
        if (!dragHasFiles(e)) return;
        dragDepth.current -= 1;
        if (dragDepth.current <= 0) {
          dragDepth.current = 0;
          setDragOver(false);
        }
      }}
      onDrop={(e) => {
        if (!dragHasFiles(e)) return;
        e.preventDefault();
        dragDepth.current = 0;
        setDragOver(false);
        const files = Array.from(e.dataTransfer.files ?? []);
        if (files.length > 0) {
          const targetRel = active.zone === "space" ? (active.spaceId ?? "") : "";
          void onDropFiles(files, targetRel);
        }
      }}
    >
      {/* 顶部长条：靠左显示当前选区标题；右侧「上传文件」按钮 */}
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

      {/* 居中 80% 表格（文件拖拽由整个右侧工作区接管，见 section 的 drag 事件） */}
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
                      if (e.key === "Enter") void commitRow(it);
                      if (e.key === "Escape") setEditId(null);
                    }}
                    onBlur={() => void commitRow(it)}
                  />
                ) : (
                  <span
                    className={`${styles.lbRowTitle} ${styles.lbRowTitleLink}`}
                    title={`${it.name}（用系统默认程序打开）`}
                    onClick={() => void openExternal(it)}
                  >
                    {it.name}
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
                          setEditDraft(it.name);
                          setEditId(it.id);
                        },
                      },
                      {
                        key: "reveal",
                        label: "打开所在文件夹",
                        icon: ICONS["folder"],
                        onClick: () => {
                          setMenuId(null);
                          void revealInFolder(it);
                        },
                      },
                      {
                        key: "chat",
                        label: "添加到聊天",
                        icon: ICONS["plus"],
                        onClick: () => {
                          setMenuId(null);
                          addToChat(it);
                        },
                      },
                      {
                        key: "delete",
                        label: "删除",
                        icon: ICONS["trash"],
                        danger: true,
                        onClick: () => {
                          setMenuId(null);
                          requestRemove(it);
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

      {/* 删除二次确认 */}
      {confirm && (
        <ConfirmDialog
          title="删除文件"
          description={`确定删除「${confirm.label}」吗？将同时删除本地文件与相关检索索引，不可恢复。`}
          confirmText="删除"
          danger
          onConfirm={confirm.onOk}
          onCancel={() => setConfirm(null)}
        />
      )}
    </section>
  );
}
