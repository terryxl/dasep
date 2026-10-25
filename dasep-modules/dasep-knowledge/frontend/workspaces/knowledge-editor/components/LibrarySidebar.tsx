import { useEffect, useRef, useState } from "react";
import { ICONS, IconDots, ConfirmDialog, Overlay, useAnchoredPopup, useAutoScrollbar, openChatWithAttachment, toast } from '@dasep-ai/component'
import { getDefaultLogger } from "@dasep-ai/common"
import { useKnowledgeRpc } from "../services/knowledge.rpc";
import {
  LIB_KINDS,
  LIB_NAV,
  type LibActive,
  type LibGroup,
  type LibItem,
} from "../data/library";
import styles from "../library.module.scss";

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
  { id: "sheet", icon: "chart", label: "新建表格 (.csv)" },
  { id: "folder", icon: "folderplus", label: "新建文件夹" }
];

/** 子文件夹（下级目录）三个点菜单项。 */
const FOLDER_MENU: SideMenuItem[] = [
  { id: "rename", icon: "pencil", label: "重命名" },
  { id: "md", icon: "filetext", label: "新建文档" },
  { id: "sheet", icon: "chart", label: "新建表格" },
  { id: "folder", icon: "folderplus", label: "新建文件夹" },
  { id: "delete", icon: "trash", label: "删除", danger: true },
];

/** 子文件行三个点菜单项。 */
const FILE_MENU: SideMenuItem[] = [
  { id: "rename", icon: "pencil", label: "重命名" },
  { id: "toChat", icon: "plus", label: "添加到聊天" },
  { id: "delete", icon: "trash", label: "删除", danger: true },
];

/**
 * 侧栏行的三个点 → 左下弹出层（sess-menu / sess-menu-item 样式，与工作空间行一致）。
 * `items` 里的 `sub` 项 hover 弹出「上传与导入」子菜单；`danger` 项红字。
 * 点击项 → `onAction(op)`（op 为菜单项 id；上传子菜单传 `upload-file` / `upload-dir`）。
 */
function SideDotsMenu({
  items,
  label,
  width,
  onAction,
}: {
  items: SideMenuItem[];
  label: string;
  width: number;
  onAction: (op: string) => void;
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
    onAction(op);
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
          className={styles.lbMenu}
          style={{ width, ...popupStyle }}
          role="menu"
          aria-label={`${label} 菜单`}
        >
          {items.map((it) => (
            <div
              key={it.id}
              role="menuitem"
              className={[
                styles.lbMenuItem,
                styles.lbMenuRow,
                it.danger ? styles.lbMenuDanger : "",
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
            </div>
          ))}
        </div>
      )}
    </>
  );
}

/** 命名输入弹层（新建/重命名共用一个；Enter 提交、Esc 取消）。 */
function NameDialog({
  title,
  initial,
  confirmText,
  onSubmit,
  onCancel,
}: {
  title: string;
  initial: string;
  confirmText?: string;
  onSubmit: (v: string) => void;
  onCancel: () => void;
}) {
  const [v, setV] = useState(initial);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onCancel]);

  return (
    <Overlay>
      <div className={styles.lbPrompt} role="dialog" aria-modal="true" aria-label={title}>
        <div className={styles.lbPromptHead}>
          <span className={styles.lbPromptTitle}>{title}</span>
          <button className={styles.lbPromptClose} aria-label="关闭" onClick={onCancel}>
            {ICONS["x"]}
          </button>
        </div>
        <input
          ref={ref}
          className={styles.lbPromptInput}
          value={v}
          spellCheck={false}
          onChange={(e) => setV(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") onSubmit(v);
            if (e.key === "Escape") onCancel();
          }}
        />
        <div className={styles.lbPromptFoot}>
          <button className={styles.lbPromptGhost} onClick={onCancel}>
            取消
          </button>
          <button className={styles.lbPromptPrimary} onClick={() => onSubmit(v)}>
            {confirmText ?? "确定"}
          </button>
        </div>
      </div>
    </Overlay>
  );
}

interface NamePromptState {
  title: string;
  initial: string;
  confirmText?: string;
  onSubmit: (v: string) => void;
}

interface ConfirmState {
  title: string;
  description: string;
  onOk: () => void;
}

/**
 * 知识库 · 左菜单（独立组件）。
 *
 * 结构：头部卡片 → 搜索 → 最近 / 本地产物（图标+文字）→
 * 我的空间 / 团队空间（可展开，展开显示空间列表）。
 * 空间/文件夹/文件行的三点菜单操作均**作用于真实 local 目录**：
 * 新建（文档/表格/文件夹）、重命名、上传与导入、删除（ConfirmDialog 二次确认）；
 * 文件的「添加到任务」= 把该文档作为**附件引用**带进聊天输入框（openChatWithAttachment）；
 */
export default function LibrarySidebar({
  active,
  onSelect,
  search,
  onSearch,
  collapsed,
  onToggle,
  groups,
  items,
  total,
  loading,
  onCreate,
  onRename,
  onRemove,
  onUpload,
}: {
  active: LibActive;
  onSelect: (a: LibActive) => void;
  search: string;
  onSearch: (v: string) => void;
  collapsed: Record<string, boolean>;
  onToggle: (group: string) => void;
  groups: LibGroup[];
  items: LibItem[];
  total: number;
  loading: boolean;
  /** 新建文件/文件夹（目录驱动）：parentRel=父目录 relPath，type=doc|sheet|folder。 */
  onCreate: (parentRel: string, name: string, type: "folder" | "doc" | "sheet") => Promise<void>;
  /** 重命名文件/文件夹（目录驱动）。 */
  onRename: (relPath: string, isDir: boolean, newName: string) => Promise<void>;
  /** 删除文件/文件夹（目录驱动；UI 已弹确认）。 */
  onRemove: (relPath: string, isDir: boolean) => Promise<void>;
  /** 上传文件（复制进 local）。 */
  onUpload: () => Promise<void>;
}) {
  const sbRef = useAutoScrollbar<HTMLDivElement>();
  const [namePrompt, setNamePrompt] = useState<NamePromptState | null>(null);
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const rpc = useKnowledgeRpc();

  /** 用系统默认程序打开本地文件（点击文件名）。 */
  const openExternal = async (it: LibItem) => {
    try {
      await rpc.dirOpenExternal(it.relPath);
    } catch (e) {
      log.error("系统打开文件失败", { op: "openExternal", fields: { relPath: it.relPath }, err: String(e) });
      toast("打开文件失败", { kind: "error" });
    }
  };

  /** 新建：命名后 onCreate。 */
  const openCreate = (parentRel: string, type: "folder" | "doc" | "sheet") => {
    const label = type === "folder" ? "新建文件夹" : type === "sheet" ? "新建表格" : "新建文档";
    setNamePrompt({
      title: label,
      initial: "",
      confirmText: "创建",
      onSubmit: async (v) => {
        const clean = v.trim();
        if (!clean) {
          setNamePrompt(null);
          return;
        }
        try {
          await onCreate(parentRel, clean, type);
          setNamePrompt(null);
        } catch (e) {
          log.error(`新建 ${type} 失败（${String(e)}）`, { op: "create", fields: { parentRel, name: clean, type } });
        }
      },
    });
  };

  /** 重命名：命名（initial=当前名）后 onRename。 */
  const openRename = (relPath: string, isDir: boolean, current: string) => {
    setNamePrompt({
      title: isDir ? "重命名文件夹" : "重命名文件",
      initial: current,
      confirmText: "保存",
      onSubmit: async (v) => {
        const clean = v.trim();
        if (!clean) {
          setNamePrompt(null);
          return;
        }
        try {
          await onRename(relPath, isDir, clean);
          setNamePrompt(null);
        } catch (e) {
          log.error(`重命名失败（${String(e)}）`, { op: "rename", fields: { relPath, newName: clean } });
        }
      },
    });
  };

  /** 删除：ConfirmDialog 二次确认后 onRemove。 */
  const openDelete = (relPath: string, isDir: boolean, label: string) => {
    setConfirm({
      title: isDir ? "删除文件夹" : "删除文件",
      description: `确定删除「${label}」吗？将同时删除本地文件与相关检索索引，不可恢复。`,
      onOk: async () => {
        try {
          await onRemove(relPath, isDir);
          setConfirm(null);
        } catch (e) {
          log.error(`删除失败（${String(e)}）`, { op: "delete", fields: { relPath, isDir } });
        }
      },
    });
  };

  return (
    <aside className={`${styles.lbSide} ${styles.lbSideFix}`}>
      <div className={styles.lbSideTop}>
        {/* 头部卡片 */}
        <div className={styles.lbHero}>
          <span className={styles.lbHeroIc}>{ICONS["book"]}</span>
          <span className={styles.lbHeroMain}>
            <span className={styles.lbHeroTitle}>知识库</span>
            <span className={styles.lbHeroSub}>共 {loading ? "…" : total} 项 · 本地运行</span>
          </span>
        </div>

        {/* 搜索 */}
        <label className={styles.lbSearch}>
          {ICONS["search"]}
          <input
            value={search}
            placeholder="搜索知识库"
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
        {/* 顶层菜单：最近 / 本地产物 */}
        <div className={styles.lbNav}>
          {LIB_NAV.map((n) => {
            const on = active.zone === n.id;
            return (
              <button
                key={n.id}
                type="button"
                className={on ? `${styles.lbNavItem} ${styles.lbNavItemOn}` : styles.lbNavItem}
                onClick={() => onSelect({ zone: n.id })}
              >
                <span className={styles.lbNavIc}>{ICONS[n.icon]}</span>
                <span className={styles.lbNavText}>{n.title}</span>
              </button>
            );
          })}
        </div>

        {/* 空间分组：我的空间 / 团队空间（点标题=选中并展开，箭头=收起；行无选中背景） */}
        {groups.map((g) => {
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
                {/* 我的空间/团队空间：新建文档/表格/文件夹、上传与导入、添加连接 */}
                <SideDotsMenu
                  items={SPACE_MENU}
                  label={g.title}
                  width={168}
                  onAction={(op) => {
                    if (op === "md") return openCreate("", "doc");
                    if (op === "sheet") return openCreate("", "sheet");
                    if (op === "folder") return openCreate("", "folder");
                    if (op === "upload-file") return void onUpload();
                    if (op === "upload-dir") return log.debug("上传文件夹（暂未实现）", { op: "upload-dir" });
                    if (op === "link") return log.debug("添加连接（暂未实现）", { op: "link" });
                  }}
                />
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
                    const onSpace = active.zone === "space" && active.spaceId === s.id;
                    const files = items.filter((it) => it.spaceId === s.id);
                    const dirRel = s.id;
                    return (
                      <div key={s.id} className={styles.lbSpaceBox}>
                        <div
                          className={[
                            styles.lbSpaceRow,
                            sCol ? styles.lbSpaceCol : "",
                            onSpace ? styles.lbSpaceOn : "",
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
                          {/* 子目录：重命名、新建、上传与导入、添加连接、删除 */}
                          <SideDotsMenu
                            items={FOLDER_MENU}
                            label={s.name}
                            width={184}
                            onAction={(op) => {
                              if (op === "rename") return openRename(dirRel, true, s.name);
                              if (op === "md") return openCreate(dirRel, "doc");
                              if (op === "sheet") return openCreate(dirRel, "sheet");
                              if (op === "folder") return openCreate(dirRel, "folder");
                              if (op === "upload-file") return void onUpload();
                              if (op === "upload-dir") return log.debug("上传文件夹（暂未实现）", { op: "upload-dir" });
                              if (op === "link") return log.debug("添加连接（暂未实现）", { op: "link" });
                              if (op === "delete") return openDelete(dirRel, true, s.name);
                            }}
                          />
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
                                  <span
                                    className={`${styles.lbSpaceFileName} ${styles.lbRowTitleLink}`}
                                    title={`${it.name}（用系统默认程序打开）`}
                                    onClick={() => void openExternal(it)}
                                  >
                                    {it.name}
                                  </span>
                                  {/* 子文件：重命名、添加到聊天、删除 */}
                                  <SideDotsMenu
                                    items={FILE_MENU}
                                    label={it.name}
                                    width={160}
                                    onAction={(op) => {
                                      if (op === "rename") return openRename(it.relPath, false, it.name);
                                      // 添加到聊天 = 把这份文档作为附件引用带进聊天输入框（不上传，路径进提示词）
                                      if (op === "toChat") return openChatWithAttachment({ name: it.name, hostPath: it.hostPath });
                                      if (op === "delete") return openDelete(it.relPath, false, it.name);
                                    }}
                                  />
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

      {/* 命名弹层（新建/重命名） */}
      {namePrompt && (
        <NameDialog
          title={namePrompt.title}
          initial={namePrompt.initial}
          confirmText={namePrompt.confirmText}
          onSubmit={namePrompt.onSubmit}
          onCancel={() => setNamePrompt(null)}
        />
      )}
      {/* 删除二次确认 */}
      {confirm && (
        <ConfirmDialog
          title={confirm.title}
          description={confirm.description}
          confirmText="删除"
          danger
          onConfirm={confirm.onOk}
          onCancel={() => setConfirm(null)}
        />
      )}
    </aside>
  );
}
