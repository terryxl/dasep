/**
 * SummaryDialog —— 单条消息「摘要」弹窗（基于公共 Overlay 蒙层）。
 *
 * 展示一条 AI 回复的要点摘要：加载中显示「正在生成摘要…」，完成显示正文；
 * 底部两个图标按钮：复制（成功短暂变 ✓）、重新生成（会覆盖当前摘要，故先二次确认）；
 * 右上角 ✕ / Esc / 点蒙层关闭（确认态下 Esc 先撤确认）。
 */

import { useEffect, useState } from "react";
import { ICONS, Overlay } from '@dasep-ai/component'
import styles from "../../styles/summary-dialog.module.scss";
import { getDefaultLogger } from '@dasep-ai/common'
const log = getDefaultLogger("dasep-ui.summary-dialog")

interface Props {
  /** 正在生成（首次或重新生成中）。 */
  loading: boolean;
  /** 摘要正文；null = 尚无。 */
  text: string | null;
  /** 当前展示的是否为读库缓存（用于「已保存」小标）。 */
  cached: boolean;
  /** 重新生成（force 调模型）。 */
  onRegenerate: () => void;
  onClose: () => void;
}

export default function SummaryDialog({ loading, text, cached, onRegenerate, onClose }: Props) {
  // 复制成功反馈：图标短暂变 ✓。
  const [copied, setCopied] = useState(false);
  // 二次确认：点「重新生成」先武装，确认后才真正调模型（避免误覆盖已有摘要）。
  const [askRegen, setAskRegen] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // 捕获阶段拦截：别连带关闭底层弹层
      e.stopPropagation();
      // 确认态下先撤确认，再按一次才关弹窗。
      if (askRegen) {
        setAskRegen(false);
        return;
      }
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose, askRegen]);

  // 进入生成态后收起确认（含外部触发）。
  useEffect(() => {
    if (loading) setAskRegen(false);
  }, [loading]);

  // 复制反馈计时：1.5s 后复位。
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);

  const hasText = !loading && text !== null && text.trim() !== "";

  const doCopy = () => {
    if (!hasText || text === null) return;
    navigator.clipboard?.writeText(text).then(
      () => setCopied(true),
      () => {},
    );
  };

  // 重新生成：有内容会被覆盖 → 先确认；否则直接生成。
  const askRegenerate = () => {
    if (hasText) {
      setAskRegen(true);
      return;
    }
    onRegenerate();
  };

  const confirmRegenerate = () => {
    setAskRegen(false);
    onRegenerate();
  };

  return (
    <Overlay onBackdropClick={onClose}>
      <div className={styles.panel} role="dialog" aria-modal="true" aria-label="摘要">
        <div className={styles.head}>
          <span className={styles.title}>摘要</span>
          {hasText && (
            <span className={styles.badge}>{cached ? "已保存" : "刚生成"}</span>
          )}
          <button className={styles.close} aria-label="关闭" onClick={onClose}>
            {ICONS["x"]}
          </button>
        </div>

        <div className={styles.body}>
          {loading ? (
            <div className={styles.placeholder}>正在生成摘要…</div>
          ) : text !== null && text.trim() !== "" ? (
            <div className={styles.text}>{text}</div>
          ) : (
            <div className={styles.placeholder}>暂无摘要</div>
          )}
        </div>

        <div className={styles.footer}>
          {askRegen ? (
            <div className={styles.confirm}>
              <span className={styles.confirmText}>将覆盖当前摘要，确定重新生成？</span>
              <button className={styles.ghost} onClick={() => setAskRegen(false)}>
                取消
              </button>
              <button
                className={`${styles.ghost} ${styles.danger}`}
                onClick={confirmRegenerate}
              >
                确定
              </button>
            </div>
          ) : (
            <>
              <button
                className={styles.iconBtn}
                data-tip={copied ? "已复制" : "复制"}
                aria-label="复制"
                onClick={doCopy}
                disabled={!hasText}
              >
                {copied ? ICONS["check"] : ICONS["copy"]}
              </button>
              <button
                className={styles.iconBtn}
                data-tip="重新生成将覆盖当前摘要，请谨慎操作"
                aria-label="重新生成"
                onClick={askRegenerate}
                disabled={loading}
              >
                {ICONS["refresh"]}
              </button>
            </>
          )}
        </div>
      </div>
    </Overlay>
  );
}
