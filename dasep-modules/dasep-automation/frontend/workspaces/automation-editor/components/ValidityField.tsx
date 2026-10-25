import { useRef, useState } from "react";
import { ICONS, useAnchoredPopup } from '@dasep-ai/component';
import { describeValidity, type Validity } from "../services/automation.data";
import styles from "../automation.module.scss";

/**
 * 有效期 —— 独立组件（按钮 + 弹出层）。
 *
 * 两个档位：长期有效（默认）；或自定义开始 / 结束时间（datetime-local 区间）。
 * 改动即时生效；点外部 / Esc 收起。
 */
export default function ValidityField({
  value,
  onChange,
  unset = false,
}: {
  value: Validity;
  onChange: (v: Validity) => void;
  /** true = 创建态尚未设置（控件显示「未设置」，不展示默认「长期有效」）。 */
  unset?: boolean;
}) {
  const ctlRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const { popupRef, popupStyle } = useAnchoredPopup(open, ctlRef, () => setOpen(false));

  const bad = !value.longTerm && value.end !== "" && value.start !== "" && value.end < value.start;

  return (
    <div className={styles.auField}>
      <span className={styles.auFieldLabel}>有效期</span>
      <button
        ref={ctlRef}
        type="button"
        className={styles.afCtl}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className={styles.afCtlText}>{unset ? "未设置" : describeValidity(value)}</span>
        {ICONS["down"]}
      </button>

      {open && (
        <div
          ref={popupRef}
          className={styles.afPanel}
          style={popupStyle}
          role="dialog"
          aria-label="有效期"
        >
          <div className={styles.afGroup}>
            <div className={styles.afPills}>
              <button
                type="button"
                className={
                  value.longTerm ? `${styles.afPill} ${styles.afPillOn}` : styles.afPill
                }
                onClick={() => onChange({ ...value, longTerm: true })}
              >
                长期有效
              </button>
              <button
                type="button"
                className={
                  !value.longTerm ? `${styles.afPill} ${styles.afPillOn}` : styles.afPill
                }
                onClick={() => onChange({ ...value, longTerm: false })}
              >
                自定义区间
              </button>
            </div>
          </div>

          {!value.longTerm && (
            <>
              <div className={styles.afGroup}>
                <div className={styles.afLbl}>开始时间</div>
                <input
                  type="datetime-local"
                  className={styles.afInput}
                  value={value.start}
                  onChange={(e) => onChange({ ...value, start: e.target.value })}
                />
              </div>
              <div className={styles.afGroup}>
                <div className={styles.afLbl}>结束时间</div>
                <input
                  type="datetime-local"
                  className={styles.afInput}
                  value={value.end}
                  onChange={(e) => onChange({ ...value, end: e.target.value })}
                />
              </div>
              {!value.start && !value.end && (
                <div className={styles.afHint}>留空表示该端不限；不填开始与结束等于长期有效。</div>
              )}
              {bad && (
                <div className={styles.afHintBad}>结束时间不能早于开始时间，请检查区间。</div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}