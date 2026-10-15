import { useState } from "react";
import shell from "../../styles/layout.module.scss";
import styles from "../../styles/automation.module.scss";
import { ICONS } from "../../components/icons";
import ConfirmDialog from "../../components/ConfirmDialog";
import AutomationEditDialog from "../../components/automation/AutomationEditDialog";
import { AlarmClock, AlarmClock28, PauseIcon, PlayIcon } from "../../components/automation/automationIcons";
import {
  EMPTY_FEATURES,
  describeFrequency,
  describeValidity,
  type AutomationForm,
  type AutomationItem,
} from "../../components/automation/automation.data";
import { uiLogger } from "../../services/log.ts";

const log = uiLogger("dasep-ui.automation");

/**
 * 自动化页面（右侧工作区，非弹窗）。
 *
 * 首次无条目：居中空态（大闹钟 + 标题 + 本地运行话术 + 创建按钮 + 三条特性）；
 * 有条目：头部右侧「创建」按钮 + 列表。每条点击弹出编辑弹层；
 * 行悬浮时右侧出现 暂停/恢复 与 删除 两个动作。
 * 通过左侧菜单「自动化」进入。
 */
export default function Automation() {
  const [items, setItems] = useState<AutomationItem[]>([]);
  /** 编辑弹层：null = 关闭；{ item: null } = 创建；{ item } = 编辑该条。 */
  const [dialog, setDialog] = useState<{ item: AutomationItem | null } | null>(null);
  const [deleting, setDeleting] = useState<AutomationItem | null>(null);

  const save = (form: AutomationForm) => {
    if (dialog?.item) {
      log.debug("更新自动化", {
        op: "update",
        where: "pages/automation/Automation.tsx#save",
        fields: { id: dialog.item.id, name: form.name },
      });
      setItems((prev) =>
        prev.map((it) => (it.id === dialog.item!.id ? { ...it, ...form } : it)),
      );
    } else {
      const id = `au-${Date.now()}`;
      log.debug("创建自动化", {
        op: "add",
        where: "pages/automation/Automation.tsx#save",
        fields: { id, name: form.name },
      });
      setItems((prev) => [
        {
          id,
          ...form,
          enabled: true,
          updated: "刚刚",
        },
        ...prev,
      ]);
    }
    setDialog(null);
  };

  const toggle = (item: AutomationItem) => {
    log.debug(item.enabled ? "暂停自动化" : "恢复自动化", {
      op: "update",
      where: "pages/automation/Automation.tsx#toggle",
      fields: { id: item.id, name: item.name },
    });
    setItems((prev) =>
      prev.map((it) =>
        it.id === item.id ? { ...it, enabled: !it.enabled, updated: "刚刚" } : it,
      ),
    );
  };

  const statusText = (it: AutomationItem) => (!it.enabled ? "已暂停" : "运行中");

  return (
    <div className={`${shell.page} ${styles.auPage}`}>
      {items.length === 0 ? (
        /* ===== 空态：居中大闹钟 + 标题 + 本地话术 + 按钮 + 三条特性 ===== */
        <div className={styles.auEmpty}>
          <div className={styles.auEmptyIcon}>
            <AlarmClock />
          </div>
          <div className={styles.auEmptyTitle}>创建第一个自动化</div>
          <div className={styles.auEmptyDesc}>
            让重复工作自动完成 —— 运行在本地，无需服务器，数据不出域。
          </div>
          <button
            type="button"
            className={styles.auEmptyBtn}
            onClick={() => setDialog({ item: null })}
          >
            {ICONS["plus"]}创建第一个自动化
          </button>
          <div className={styles.auFeatures}>
            {EMPTY_FEATURES.map((f) => (
              <div key={f.title} className={styles.auFeat}>
                <span className={styles.auFeatIc}>{ICONS["check"]}</span>
                <span className={styles.auFeatMain}>
                  <span className={styles.auFeatTitle}>{f.title}</span>
                  <span className={styles.auFeatDesc}>{f.desc}</span>
                </span>
              </div>
            ))}
          </div>
        </div>
      ) : (
        /* ===== 列表态：头部创建按钮在右上角 ===== */
        <>
          <div className={styles.auHead}>
            <div>
              <div className={styles.auTitle}>我的自动化</div>
              <div className={styles.auCount}>共 {items.length} 条 · 均运行在本机</div>
            </div>
            <button
              type="button"
              className={styles.auCreate}
              onClick={() => setDialog({ item: null })}
            >
              {ICONS["plus"]}创建
            </button>
          </div>

          <div className={styles.auList}>
            {items.map((it) => (
              <div
                key={it.id}
                className={styles.auRow}
                onClick={() => setDialog({ item: it })}
              >
                <span className={styles.auRowIc}>
                  <AlarmClock28 />
                </span>
                <span className={styles.auRowMain}>
                  <span className={styles.auRowName}>{it.name}</span>
                  <span className={styles.auRowMeta}>
                    {describeFrequency(it.frequency)} · {describeValidity(it.validity)} ·{" "}
                    {it.updated}
                  </span>
                </span>

                {/* 默认显示状态；悬浮时替换为 暂停/恢复 + 删除 */}
                <span
                  className={
                    it.enabled
                      ? `${styles.auSt} ${styles.auStOn}`
                      : `${styles.auSt} ${styles.auStOff}`
                  }
                >
                  <span className={it.enabled ? styles.auStDotOn : styles.auStDotOff} />
                  {statusText(it)}
                </span>

                <span className={styles.auHover}>
                  <button
                    type="button"
                    className={styles.auHoverBtn}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggle(it);
                    }}
                  >
                    {it.enabled ? <PauseIcon /> : <PlayIcon />}
                    {it.enabled ? "暂停" : "恢复"}
                  </button>
                  <button
                    type="button"
                    className={`${styles.auHoverBtn} ${styles.auHoverDanger}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      setDeleting(it);
                    }}
                  >
                    {ICONS["trash"]}
                    删除
                  </button>
                </span>
              </div>
            ))}
          </div>
        </>
      )}

      {dialog !== null && (
        <AutomationEditDialog
          initial={dialog.item}
          onSubmit={save}
          onClose={() => setDialog(null)}
        />
      )}

      {deleting !== null && (
        <ConfirmDialog
          title="删除自动化"
          description={`确定删除「${deleting.name}」吗？删除后该条不再运行，此操作不可撤销。`}
          confirmText="删除"
          danger
          onConfirm={() => {
            log.debug("删除自动化", {
              op: "remove",
              where: "pages/automation/Automation.tsx#delete",
              fields: { id: deleting.id, name: deleting.name },
            });
            setItems((prev) => prev.filter((it) => it.id !== deleting.id));
            setDeleting(null);
          }}
          onCancel={() => setDeleting(null)}
        />
      )}
    </div>
  );
}