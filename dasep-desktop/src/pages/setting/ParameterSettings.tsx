import { useEffect, useState, type CSSProperties } from "react";
import SettingsHeader from "../../components/setting/SettingsHeader";
import { ConfirmDialog, ICONS } from '@dasep-ai/component'
import {
  CHAT_TAG_ICONS,
  CHAT_TAG_PALETTE,
  DEFAULT_CHAT_TAGS,
  tagColorVar,
  type ChatTag,
} from "@dasep-ai/component/src/chat-view/store/chatTags.ts";
import { getChatTags, setChatTags } from "@dasep-ai/component/src/chat-view/store/chatTagsStore.ts";
import styles from "../../styles/param-settings.module.scss";

export const name = "setting-params";
/** 系统配置左侧子菜单：聊天标签 + 缓存管理（后者为占位空页）。 */
const SUBMENU = [
  { id: "chat-tags", label: "聊天标签" },
  { id: "cache", label: "缓存管理" },
] as const;

/** 当前展开的选择板：哪一行的哪个字段。 */
type OpenPicker = { id: string; field: "color" | "icon" } | null;

/** 主键冲突的行：主键为空、或与他人重复的标签 id 集合（保存前校验用）。 */
function conflictIds(list: ChatTag[]): Set<string> {
  const count = new Map<string, number>();
  for (const t of list) {
    const k = t.key.trim();
    if (k) count.set(k, (count.get(k) ?? 0) + 1);
  }
  const bad = new Set<string>();
  for (const t of list) {
    const k = t.key.trim();
    if (!k || (count.get(k) ?? 0) > 1) bad.add(t.id);
  }
  return bad;
}

/**
 * 设置 · 参数配置
 *
 * 顶栏下方再分「竖列子菜单 + 内容区」：子菜单目前仅「聊天标签」一项，
 * 内容区是该标签项的配置表（名字 / 顺序 / 颜色 / 图标）与「添加」。
 * 颜色、图标两列各自点击弹出一个选择板（数字越大的行 z-index 越高）。
 */
export default function ParameterSettings() {
  const [sub, setSub] = useState<string>(SUBMENU[0].id);
  // 初始先用默认标签占位；挂载后从 config.yml 读真源（有配置用配置，无配置即默认）
  const [tags, setTags] = useState<ChatTag[]>(() =>
    [...DEFAULT_CHAT_TAGS].sort((a, b) => a.order - b.order),
  );
  const [open, setOpen] = useState<OpenPicker>(null);
  const [saved, setSaved] = useState(false);
  /** 待删除确认的标签 id。 */
  const [confirmId, setConfirmId] = useState<string | null>(null);
  /** 「撤销改动」待确认。 */
  const [confirmUndo, setConfirmUndo] = useState(false);

  useEffect(() => {
    let alive = true;
    void getChatTags().then((list) => {
      if (alive) setTags(list);
    });
    return () => {
      alive = false;
    };
  }, []);

  /** 主键冲突的行（实时派生：空主键或重复主键）。 */
  const badKeys = conflictIds(tags);

  // 「保存所有改动」：主键必须非空且唯一，校验通过才整份写回 config.yml
  // （无配置时也会把当前值写入）；主键统一 trim 后再落库。
  const saveAll = () => {
    if (badKeys.size) return;
    const normalized = tags.map((t) => ({ ...t, key: t.key.trim() }));
    setTags(normalized);
    void setChatTags(normalized);
    setSaved(true);
    window.setTimeout(() => setSaved(false), 1500);
  };

  // 「撤销改动」：丢弃未保存的编辑 —— 重读 config.yml，有已保存值则恢复该值，
  // 无配置则恢复内置默认的三个（getChatTags 内部即此语义）。
  const undoChanges = () => {
    setOpen(null);
    void getChatTags().then(setTags);
  };

  const patch = (id: string, p: Partial<ChatTag>) =>
    setTags((cur) => cur.map((t) => (t.id === id ? { ...t, ...p } : t)));

  const addTag = () => {
    const stamp = Date.now();
    setTags((cur) => [
      ...cur,
      {
        id: `tag-${stamp}`,
        key: `tag-${stamp}`,
        name: "新标签",
        order: cur.reduce((m, t) => Math.max(m, t.order), 0) + 1,
        color: "blue-3",
        icon: "tag",
      },
    ]);
  };

  const removeTag = (id: string) => {
    setOpen(null);
    setTags((cur) => cur.filter((t) => t.id !== id));
  };

  const toggle = (id: string, field: "color" | "icon") =>
    setOpen((cur) => (cur && cur.id === id && cur.field === field ? null : { id, field }));

  // 点选择板外部 / Esc 关闭（触发按钮与面板都带 data-picker，命中即不关）
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      const el = e.target as Element | null;
      if (el?.closest("[data-picker]")) return;
      setOpen(null);
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(null);
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onEsc);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onEsc);
    };
  }, [open]);

  // 只在进入页面（首次挂载）时按「顺序」排一次；编辑顺序值不即时重排。
  const rows = tags;
  const colorLabel = (id: string) =>
    CHAT_TAG_PALETTE.find((c) => c.id === id)?.label ?? id;

  return (
    <>
      <SettingsHeader title="系统管理" subtitle="系统参数与运行配置" />

      <div className={styles.root}>
        <nav className={styles.subNav}>
          {SUBMENU.map((m) => (
            <button
              key={m.id}
              type="button"
              className={sub === m.id ? `${styles.subItem} ${styles.subOn}` : styles.subItem}
              onClick={() => setSub(m.id)}
            >
              {m.label}
            </button>
          ))}
        </nav>

        <div className={styles.pane}>
          {sub === "chat-tags" ? (
            <>
          <div className={styles.paneHead}>
            <div>
              <div className={styles.paneTitle}>聊天标签</div>
              <div className={styles.paneSub}>聊天消息下方「标签」的选项：名称、顺序、颜色与图标</div>
            </div>
            <div className={styles.headActions}>
              <button
                type="button"
                className={styles.undoBtn}
                onClick={() => setConfirmUndo(true)}
              >
                {ICONS["refresh"]}
                撤销改动
              </button>
              <button type="button" className={styles.saveBtn} onClick={saveAll}>
                {ICONS["save"]}
                {saved ? "已保存" : "保存所有改动"}
              </button>
              <button type="button" className={styles.addBtn} onClick={addTag}>
                {ICONS["plus"]}
                添加
              </button>
            </div>
          </div>

          {badKeys.size > 0 && (
            <div className={styles.errorBar} role="alert">
              {ICONS["alert"]}
              主键不能为空且必须唯一，请修改后再保存
            </div>
          )}

          <div className={styles.table}>
            <div className={`${styles.tr} ${styles.th}`}>
              <span>名字</span>
              <span>主键</span>
              <span>顺序</span>
              <span>颜色</span>
              <span>图标</span>
              <span />
            </div>

            {rows.map((t) => (
              <div
                className={open?.id === t.id ? `${styles.tr} ${styles.trOpen}` : styles.tr}
                key={t.id}
              >
                <input
                  className={styles.nameInput}
                  value={t.name}
                  maxLength={6}
                  onChange={(e) => patch(t.id, { name: e.target.value })}
                />
                <input
                  className={
                    badKeys.has(t.id) ? `${styles.keyInput} ${styles.keyInputBad}` : styles.keyInput
                  }
                  value={t.key}
                  maxLength={32}
                  spellCheck={false}
                  placeholder="主键"
                  aria-invalid={badKeys.has(t.id) || undefined}
                  onChange={(e) => patch(t.id, { key: e.target.value })}
                />
                <input
                  className={styles.orderInput}
                  type="number"
                  min={1}
                  value={t.order}
                  onChange={(e) => patch(t.id, { order: Number(e.target.value) || 0 })}
                />

                {/* 颜色：触发按钮显示当前色，点开色板选择 */
                }
                <div className={styles.picker} data-picker>
                  <button
                    type="button"
                    className={styles.trigger}
                    onClick={() => toggle(t.id, "color")}
                  >
                    <span
                      className={styles.dot}
                      style={{ "--c": `var(${tagColorVar(t.color)})` } as CSSProperties}
                    />
                    <span className={styles.triggerText}>{colorLabel(t.color)}</span>
                    {ICONS["down"]}
                  </button>
                  {open?.id === t.id && open.field === "color" && (
                    <div className={`${styles.panel} ${styles.colorPanel}`}>
                      {CHAT_TAG_PALETTE.map((c) => (
                        <button
                          key={c.id}
                          type="button"
                          title={c.label}
                          aria-label={c.label}
                          className={
                            t.color === c.id ? `${styles.swatch} ${styles.swatchOn}` : styles.swatch
                          }
                          style={{ "--c": `var(${tagColorVar(c.id)})` } as CSSProperties}
                          onClick={() => {
                            patch(t.id, { color: c.id });
                            setOpen(null);
                          }}
                        />
                      ))}
                    </div>
                  )}
                </div>

                {/* 图标列：点开图标选择板（ICONS 自绘 SVG） */}
                <div className={styles.picker} data-picker>
                  <button
                    type="button"
                    className={styles.trigger}
                    onClick={() => toggle(t.id, "icon")}
                  >
                    <span className={styles.triggerIcon}>{ICONS[t.icon]}</span>
                    {ICONS["down"]}
                  </button>
                  {open?.id === t.id && open.field === "icon" && (
                    <div className={`${styles.panel} ${styles.iconPanel}`}>
                      {CHAT_TAG_ICONS.map((key) => (
                        <button
                          key={key}
                          type="button"
                          aria-label={key}
                          className={
                            t.icon === key ? `${styles.iconBtn} ${styles.iconOn}` : styles.iconBtn
                          }
                          onClick={() => {
                            patch(t.id, { icon: key });
                            setOpen(null);
                          }}
                        >
                          {ICONS[key]}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  className={styles.delBtn}
                  onClick={() => setConfirmId(t.id)}
                >
                  删除
                </button>
              </div>
            ))}
          </div>
            </>
          ) : (
            <div className={styles.cachePane}>
              <div className={styles.paneTitle}>缓存管理</div>
              <div className={styles.paneSub}>本地缓存与存储清理（功能开发中，敬请期待）</div>
            </div>
          )}
        </div>
      </div>

      {confirmUndo && (
        <ConfirmDialog
          title="撤销改动"
          confirmText="撤销改动"
          description={
            <>将丢弃当前未保存的修改，恢复为上次保存到配置的标签；若配置中尚无记录，则恢复内置默认的三个（原始材料 / 待复核 / 重点条款）。</>
          }
          onConfirm={() => {
            undoChanges();
            setConfirmUndo(false);
          }}
          onCancel={() => setConfirmUndo(false)}
        />
      )}

      {confirmId && (
        <ConfirmDialog
          title="删除标签"
          danger
          confirmText="删除"
          description={
            <>
              确定删除标签「
              <strong>{tags.find((t) => t.id === confirmId)?.name ?? ""}</strong>
              」？该操作不可撤销。
            </>
          }
          onConfirm={() => {
            removeTag(confirmId);
            setConfirmId(null);
          }}
          onCancel={() => setConfirmId(null)}
        />
      )}
    </>
  );
}
