import { useEffect, useRef, useState } from "react";
import SettingsHeader from "../../components/setting/SettingsHeader";
import Segmented from "../../components/setting/Segmented";
import WorkspaceFlow from "../../components/chat/WorkspaceFlow";
import { useWorkspace } from "../../hooks/useWorkspace";
import { useTheme } from "../../hooks/useTheme";
import { useModelChainEnabled, setModelChainEnabled } from "../../store/modelChainStore";
import {
  useProcessDisplayMode,
  setProcessDisplayMode,
  PROCESS_DISPLAY_MODES,
  type ProcessDisplayMode,
} from "../../store/thinkingChainStore";
import type { ThemeChoice } from "../../store/themeStore";
import { ICONS } from "../../components/icons";
import styles from "../../styles/model-settings.module.scss";

/** 外观分段：界面文案 → 主题取值。 */
const THEME_OPTIONS: ReadonlyArray<{ label: string; value: ThemeChoice }> = [
  { label: "深色", value: "dark" },
  { label: "浅色", value: "light" },
  { label: "跟随系统", value: "system" },
];

/**
 * 设置 · 通用
 * 参考 design/settings.html「通用」区块：显示 + 工作空间（默认数据域已去掉）。
 * 默认工作空间复用聊天窗的整套 WorkspaceFlow（历史列表 / 创建项目 / 目录浏览器，
 * 同一份 useWorkspace 单例）；按钮只做锚点 + 浮层开关。
 * 默认工作空间的持久化走 DSH settings（dasep-models.defaultWorkspace），见
 * src/store/workspaceStore.ts —— 与聊天窗创建/登记的工作空间同一份 DSH 存储。
 */
export default function GeneralSettings() {
  const { choice, set: setTheme } = useTheme();
  const chainEnabled = useModelChainEnabled();
  const processMode = useProcessDisplayMode();
  const { default: defaultWs, defaultPath } = useWorkspace();
  const [wsOpen, setWsOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);

  const workspaceLabel =
    defaultWs?.name ??
    (defaultPath ? (defaultPath.split(/[\\/]/).filter(Boolean).pop() ?? defaultPath) : null) ??
    "设置工作空间";

  // 浮层开着时 Esc 只收浮层、不透传到底层设置弹窗（捕获阶段截断）。
  useEffect(() => {
    if (!wsOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setWsOpen(false);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [wsOpen]);

  const currentLabel =
    PROCESS_DISPLAY_MODES.find((o) => o.value === processMode)?.label ?? "标准";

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
              <Segmented
                options={THEME_OPTIONS.map((o) => o.label)}
                value={THEME_OPTIONS.find((o) => o.value === choice)?.label ?? "深色"}
                onChange={(label) => {
                  const opt = THEME_OPTIONS.find((o) => o.label === label);
                  if (opt) setTheme(opt.value);
                }}
              />
            </div>
          </div>
          <div className={styles.row}>
            <div className={styles.rowMain}>
              <div className={styles.lb}>模型调用链</div>
              <div className={styles.ds}>记录每次模型交互与工具调用；聊天内回复始终展示执行过程，关闭时仅隐藏独立「调用链」入口</div>
            </div>
            <div className={styles.val}>
              <Segmented
                options={["关闭", "开启"]}
                value={chainEnabled ? "开启" : "关闭"}
                onChange={(label) => {
                  void setModelChainEnabled(label === "开启");
                }}
              />
            </div>
          </div>
          <div className={styles.row}>
            <div className={styles.rowMain}>
              <div className={styles.lb}>工作步骤展示</div>
              <div className={styles.ds}>控制模型思考、工具调用、工具结果与中间输出的呈现密度：简洁（仅摘要）/ 标准（卡片折叠）/ 详细（卡片展开）/ 完全展开（含内部明细）</div>
            </div>
            <div className={styles.val}>
              <select
                className={styles.wsBtn}
                value={currentLabel}
                onChange={(e) => {
                  const next = PROCESS_DISPLAY_MODES.find((o) => o.label === e.target.value);
                  if (next) void setProcessDisplayMode(next.value as ProcessDisplayMode);
                }}
                title="选择工作步骤展示密度"
              >
                {PROCESS_DISPLAY_MODES.map((o) => (
                  <option key={o.value} value={o.label}>
                    {o.label}
                  </option>
                ))}
              </select>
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
                ref={btnRef}
                type="button"
                className={defaultWs ? styles.wsBtn : `${styles.wsBtn} ${styles.wsEmpty}`}
                onClick={() => setWsOpen((v) => !v)}
                title={`点击选择 / 创建默认工作空间 · 当前：${defaultWs?.name ?? workspaceLabel}`}
              >
                <span>{workspaceLabel}</span>
                {ICONS["down"]}
              </button>
            </div>
          </div>
        </section>
      </div>

      {/* 浮层 + 创建项目 + 目录浏览器 + 选择器蒙层：与聊天窗共用同一套（高于设置蒙层 900 浮起） */}
      <WorkspaceFlow
        anchor={btnRef.current}
        open={wsOpen}
        onOpenChange={setWsOpen}
        scope="default"
        zIndex={950}
        placement="top-left"
      />
    </>
  );
}
