import { useCallback, useEffect, useState } from "react";
import SettingsHeader from "../../components/setting/SettingsHeader";
import { ICONS, toast, createRpcClient, type MainMemoryListResult } from "@dasep-ai/component";
import { errorFields } from "@dasep-ai/component/src/chat-view/services/log.ts";
import { getDefaultLogger } from "@dasep-ai/common";
import styles from "../../styles/memory-settings.module.scss";

const client = createRpcClient();
const log = getDefaultLogger("dasep-ui.memory");

export const name = "setting-memory";

/**
 * 设置 · 记忆管理（主程序域，一级 tab）。
 *
 * 治理 `~/.dasep/storage/MAIN.md` 的 `## 自动蒸馏` 段：
 *   - 列表：条目正文 + 来源标注（蒸馏=自动蒸馏写入；手动=人改过的条目）；
 *   - 编辑 / 删除 / 清空：每次治理成功后置「手动锁」——自动蒸馏此后整段跳过本段
 *     （人改优先，被删/被改条目不复活），直到用户点「解锁恢复自动蒸馏」；
 *   - 投影来源当前无写入方，列表不产生投影条目（注脚说明）。
 *
 * 边界：不碰会话消息、不碰员工域 SELF/TEAM；蒸馏默认关行为不变（锁不存在时蒸馏照旧）。
 */
export default function MemorySettings() {
  const [data, setData] = useState<MainMemoryListResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [addDraft, setAddDraft] = useState("");

  const load = useCallback(async () => {
    try {
      const result = await client.listMainMemories();
      setData(result);
    } catch (err) {
      log.warn("读取 MAIN 记忆列表失败", {
        op: "listMainMemories",
        where: "pages/setting/MemorySettings.tsx",
        fields: errorFields(err),
      });
      toast("读取记忆列表失败", { kind: "error" });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const guard = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };

  const onAdd = () =>
    guard(async () => {
      const text = addDraft.trim();
      if (text === "") return;
      try {
        const result = await client.addMainMemory(text);
        setData(result);
        setAddDraft("");
        toast("已新增并锁定本段（自动蒸馏不再覆盖）", { kind: "success" });
      } catch (err) {
        log.warn("新增 MAIN 记忆条目失败", {
          op: "addMainMemory",
          where: "pages/setting/MemorySettings.tsx",
          fields: errorFields(err, { chars: text.length }),
        });
        toast("新增失败", { kind: "error" });
      }
    });

  const onSaveEdit = (index: number) =>
    guard(async () => {
      const text = editDraft.trim();
      if (text === "") return;
      try {
        const result = await client.editMainMemory(index, text);
        setData(result);
        setEditingIndex(null);
        toast("已保存并锁定本段（自动蒸馏不再覆盖）", { kind: "success" });
      } catch (err) {
        log.warn("编辑 MAIN 记忆条目失败", {
          op: "editMainMemory",
          where: "pages/setting/MemorySettings.tsx",
          fields: errorFields(err, { index }),
        });
        toast("保存失败", { kind: "error" });
      }
    });

  const onRemove = (index: number) =>
    guard(async () => {
      if (!window.confirm("删除这条记忆？此后自动蒸馏不会再写回它。")) return;
      try {
        const result = await client.removeMainMemory(index);
        setData(result);
        toast("已删除并锁定本段", { kind: "success" });
      } catch (err) {
        log.warn("删除 MAIN 记忆条目失败", {
          op: "removeMainMemory",
          where: "pages/setting/MemorySettings.tsx",
          fields: errorFields(err, { index }),
        });
        toast("删除失败", { kind: "error" });
      }
    });

  const onClear = () =>
    guard(async () => {
      if (!window.confirm("清空整个自动蒸馏段？此后自动蒸馏不会再写回任何已有条目。")) return;
      try {
        const result = await client.clearMainMemories();
        setData(result);
        toast("已清空并锁定本段", { kind: "success" });
      } catch (err) {
        log.warn("清空 MAIN 蒸馏段失败", {
          op: "clearMainMemories",
          where: "pages/setting/MemorySettings.tsx",
          fields: errorFields(err),
        });
        toast("清空失败", { kind: "error" });
      }
    });

  const onUnlock = () =>
    guard(async () => {
      if (!window.confirm("解锁后，下一轮自动蒸馏会整段重写本蒸馏段（人改内容可能被覆盖）。确认解锁？")) return;
      try {
        const lock = await client.unlockMainMemories();
        setData((prev) => (prev === null ? prev : { ...prev, lock }));
        toast("已解锁，自动蒸馏恢复正常", { kind: "success" });
      } catch (err) {
        log.warn("解锁 MAIN 蒸馏段失败", {
          op: "unlockMainMemories",
          where: "pages/setting/MemorySettings.tsx",
          fields: errorFields(err),
        });
        toast("解锁失败", { kind: "error" });
      }
    });

  const locked = data?.lock.locked ?? false;
  const opLabel: Record<string, string> = { add: "新增", edit: "编辑", remove: "删除", clear: "清空" };

  return (
    <>
      <SettingsHeader
        title="记忆管理"
        subtitle="主程序长期记忆条目治理 · 人改优先于自动蒸馏"
        action={
          <button
            type="button"
            className={styles.dangerBtn}
            onClick={() => void onClear()}
            disabled={busy || !data || data.entries.length === 0}
          >
            {ICONS["trash"]}
            清空蒸馏段
          </button>
        }
      />
      <div className={styles.root}>
        {loading || data === null ? (
          <div className={styles.loading}>读取中…</div>
        ) : (
          <>
            {locked && (
              <div className={styles.lockBanner}>
                {ICONS["lock"]}
                <div className={styles.lockText}>
                  蒸馏段已手动锁定
                  {data.lock.op !== "" ? `（最近操作：${opLabel[data.lock.op] ?? data.lock.op}）` : ""}
                  ：自动蒸馏不会再整段改写本段，已删 / 已改条目不复活。
                  如需恢复自动蒸馏，请点右侧「解锁」。
                </div>
                <button
                  type="button"
                  className={styles.miniBtn}
                  onClick={() => void onUnlock()}
                  disabled={busy}
                >
                  解锁恢复自动蒸馏
                </button>
              </div>
            )}
            <div className={styles.addRow}>
              <input
                className={styles.addInput}
                value={addDraft}
                onChange={(e) => setAddDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void onAdd();
                }}
                placeholder="手动添加一条长期记忆（如「回复统一用表格」），回车即保存"
                aria-label="新增记忆条目"
                maxLength={2000}
              />
              <button
                type="button"
                className={styles.primaryBtn}
                onClick={() => void onAdd()}
                disabled={busy || addDraft.trim() === ""}
              >
                新增
              </button>
            </div>
            {data.entries.length === 0 ? (
              <div className={styles.empty}>
                <div>暂无主程序长期记忆条目。</div>
                <div>
                  可以在上方输入框手动添加一条；开启「设置 · 通用 · 长会话 · 长期记忆」后，
                  <br />
                  自动蒸馏也会把跨会话有价值的信息（决策、约定、用户偏好等）沉淀到这里。
                </div>
              </div>
            ) : (
              <div className={styles.list}>
                {data.entries.map((entry) => (
                  <div className={styles.row} key={entry.index}>
                    <span className={`${styles.badge} ${entry.source === "manual" ? styles.badgeManual : ""}`}>
                      {entry.source === "manual" ? "手动" : "蒸馏"}
                    </span>
                    {editingIndex === entry.index ? (
                      <>
                        <input
                          className={styles.editInput}
                          value={editDraft}
                          onChange={(e) => setEditDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") void onSaveEdit(entry.index);
                            if (e.key === "Escape") setEditingIndex(null);
                          }}
                          aria-label="编辑记忆条目"
                        />
                        <div className={styles.rowActions}>
                          <button
                            type="button"
                            className={styles.miniBtn}
                            onClick={() => void onSaveEdit(entry.index)}
                            disabled={busy || editDraft.trim() === ""}
                          >
                            {ICONS["save"]}
                            保存
                          </button>
                          <button
                            type="button"
                            className={styles.miniBtn}
                            onClick={() => setEditingIndex(null)}
                            disabled={busy}
                          >
                            取消
                          </button>
                        </div>
                      </>
                    ) : (
                      <>
                        <div className={styles.rowText}>{entry.text}</div>
                        <div className={styles.rowActions}>
                          <button
                            type="button"
                            className={styles.miniBtn}
                            onClick={() => {
                              setEditingIndex(entry.index);
                              setEditDraft(entry.text);
                            }}
                            disabled={busy}
                          >
                            {ICONS["pencil"]}
                            编辑
                          </button>
                          <button
                            type="button"
                            className={`${styles.miniBtn} ${styles.miniDanger}`}
                            onClick={() => void onRemove(entry.index)}
                            disabled={busy}
                          >
                            {ICONS["trash"]}
                            删除
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                ))}
              </div>
            )}
            <div className={styles.footnote}>
              记忆文件：{data.path}（来源「投影」当前无写入方；员工域 SELF/TEAM 记忆不在此列）
            </div>
          </>
        )}
      </div>
    </>
  );
}
