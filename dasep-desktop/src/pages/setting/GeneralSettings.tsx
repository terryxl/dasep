import { useState } from "react";
import SettingsHeader from "../../components/setting/SettingsHeader";
import Segmented from "../../components/setting/Segmented";
import CreateProjectDialog from "../../components/chat/CreateProjectDialog";
import { useWorkspace } from "../../hooks/useWorkspace";
import { ICONS } from "../../components/icons";
import styles from "../../styles/model-settings.module.scss";

/**
 * 设置 · 通用
 * 参考 design/settings.html「通用」区块：显示 + 工作空间（默认数据域已去掉）。
 * 默认工作空间未设置时按钮显示「设置工作空间」；点击弹出与聊天窗口一致的「创建项目」弹窗。
 */
export default function GeneralSettings() {
  const [theme, setTheme] = useState("深色");
  const {
    current,
    currentPath,
    createOpen,
    createName,
    createPath,
    setCreateName,
    openCreate,
    closeCreate,
    submitCreate,
    busy,
    error,
    pickFolder,
  } = useWorkspace();

  const workspaceLabel =
    current?.name ??
    (currentPath ? (currentPath.split(/[\\/]/).filter(Boolean).pop() ?? currentPath) : null) ??
    "设置工作空间";

  return (
    <>
      <SettingsHeader title="通用" subtitle="基础显示与默认工作空间" />

      <div className={styles.body}>
        <section className={styles.card}>
          <div className={styles.gt}>显示</div>
          <div className={styles.row}>
            <div className={styles.rowMain}>
              <div className={styles.lb}>外观</div>
              <div className={styles.ds}>跟随系统时自动切换深浅色</div>
            </div>
            <div className={styles.val}>
              <Segmented options={["深色", "浅色", "跟随系统"]} value={theme} onChange={setTheme} />
            </div>
          </div>
        </section>

        <section className={styles.card}>
          <div className={styles.gt}>工作空间</div>
          <div className={styles.row}>
            <div className={styles.rowMain}>
              <div className={styles.lb}>默认工作空间</div>
              <div className={styles.ds}>新会话的默认上下文</div>
            </div>
            <div className={styles.val}>
              <button
                type="button"
                className={current ? styles.wsBtn : `${styles.wsBtn} ${styles.wsEmpty}`}
                onClick={openCreate}
                title="点击创建 / 切换默认工作空间"
              >
                <span>{workspaceLabel}</span>
                {ICONS["down"]}
              </button>
            </div>
          </div>
        </section>
      </div>

      {createOpen && (
        <CreateProjectDialog
          name={createName}
          path={createPath}
          busy={busy}
          error={error}
          onName={setCreateName}
          onPickFolder={() => void pickFolder("create")}
          onSubmit={() => void submitCreate()}
          onClose={closeCreate}
        />
      )}
    </>
  );
}