import { useRef, useState } from "react";
import { ICONS, useAnchoredPopup } from '@dasep-ai/component';
import PillSelect from "./PillSelect";
import {
  CYCLE_KINDS,
  WEEKDAY_NAMES,
  describeFrequency,
  type Frequency,
  type Weekday,
} from "../services/automation.data";
import styles from "../automation.module.scss";

const WEEKDAYS: Weekday[] = [0, 1, 2, 3, 4, 5, 6];

const numberOpts = (n: number, suffix: string) =>
  Array.from({ length: n }, (_, i) => ({ value: `${i + 1}`, label: `${i + 1} ${suffix}` }));

/**
 * 执行频率 —— 独立组件（控件 + 弹出层）。
 *
 * 点击控件从右上弹出层，含两个 tab：
 * - 周期：单次 / 每天 / 每周 / 双周 / 每月 / 每年，选中后显示对应设置；
 * - 间隔：每周几（可多选）+ 每隔几小时执行 1 次。
 * 改动即时生效；点外部 / Esc 收起。
 */
export default function FrequencyField({
  value,
  onChange,
  unset = false,
}: {
  value: Frequency;
  onChange: (v: Frequency) => void;
  /** true = 创建态尚未设置（控件显示「未设置」，不展示占位默认值）。 */
  unset?: boolean;
}) {
  const ctlRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const { popupRef, popupStyle } = useAnchoredPopup(open, ctlRef, () => setOpen(false));

  const patch = (partial: Partial<Frequency>) => onChange({ ...value, ...partial });
  const toggleDay = (d: Weekday) =>
    value.weekdays.includes(d)
      ? patch({ weekdays: value.weekdays.filter((x) => x !== d) })
      : patch({ weekdays: [...value.weekdays, d] });

  return (
    <div className={styles.auField}>
      <span className={styles.auFieldLabel}>执行频率</span>
      <button
        ref={ctlRef}
        type="button"
        className={styles.afCtl}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className={styles.afCtlText}>{unset ? "未设置" : describeFrequency(value)}</span>
        {ICONS["down"]}
      </button>

      {open && (
        <div
          ref={popupRef}
          className={styles.afPanel}
          style={popupStyle}
          role="dialog"
          aria-label="执行频率"
        >
          <div className={styles.afTabs}>
            <button
              type="button"
              className={value.mode === "cycle" ? `${styles.afTab} ${styles.afTabOn}` : styles.afTab}
              onClick={() => patch({ mode: "cycle" })}
            >
              周期
            </button>
            <button
              type="button"
              className={value.mode === "interval" ? `${styles.afTab} ${styles.afTabOn}` : styles.afTab}
              onClick={() => patch({ mode: "interval" })}
            >
              间隔
            </button>
          </div>

          {value.mode === "cycle" ? (
            <>
              <div className={styles.afGroup}>
                <div className={styles.afPills}>
                  {CYCLE_KINDS.map((k) => (
                    <button
                      key={k.id}
                      type="button"
                      className={
                        value.kind === k.id ? `${styles.afPill} ${styles.afPillOn}` : styles.afPill
                      }
                      onClick={() => patch({ mode: "cycle", kind: k.id })}
                    >
                      {k.label}
                    </button>
                  ))}
                </div>
              </div>

              {value.kind === "once" && (
                <div className={styles.afGroup}>
                  <div className={styles.afLbl}>执行时间</div>
                  <input
                    type="datetime-local"
                    className={styles.afInput}
                    value={value.onceAt}
                    onChange={(e) => patch({ onceAt: e.target.value })}
                  />
                </div>
              )}

              {(value.kind === "weekly" || value.kind === "biweekly") && (
                <div className={styles.afGroup}>
                  <div className={styles.afLbl}>每周几（可多选）</div>
                  <div className={styles.afPills}>
                    {WEEKDAYS.map((d) => (
                      <button
                        key={d}
                        type="button"
                        className={
                          value.weekdays.includes(d)
                            ? `${styles.afPill} ${styles.afPillOn}`
                            : styles.afPill
                        }
                        onClick={() => toggleDay(d)}
                      >
                        {WEEKDAY_NAMES[d]}
                      </button>
                    ))}
                  </div>
                  <div className={styles.afLbl}>执行时间</div>
                  <input
                    type="time"
                    className={styles.afInput}
                    value={value.time}
                    onChange={(e) => patch({ time: e.target.value })}
                  />
                </div>
              )}

              {value.kind === "daily" && (
                <div className={styles.afGroup}>
                  <div className={styles.afLbl}>执行时间</div>
                  <input
                    type="time"
                    className={styles.afInput}
                    value={value.time}
                    onChange={(e) => patch({ time: e.target.value })}
                  />
                </div>
              )}

              {value.kind === "monthly" && (
                <div className={styles.afGroup}>
                  <div className={styles.afLbl}>每月第几天</div>
                  <PillSelect
                    options={numberOpts(31, "号")}
                    value={value.monthlyDay}
                    onChange={(v) => patch({ monthlyDay: v })}
                  />
                  <div className={styles.afLbl}>执行时间</div>
                  <input
                    type="time"
                    className={styles.afInput}
                    value={value.time}
                    onChange={(e) => patch({ time: e.target.value })}
                  />
                </div>
              )}

              {value.kind === "yearly" && (
                <div className={styles.afGroup}>
                  <div className={styles.afLbl}>每年几月几日</div>
                  <div className={styles.afRow}>
                    <PillSelect
                      options={numberOpts(12, "月")}
                      value={value.month}
                      onChange={(v) => patch({ month: v })}
                    />
                    <PillSelect
                      options={numberOpts(31, "日")}
                      value={value.day}
                      onChange={(v) => patch({ day: v })}
                    />
                  </div>
                  <div className={styles.afLbl}>执行时间</div>
                  <input
                    type="time"
                    className={styles.afInput}
                    value={value.time}
                    onChange={(e) => patch({ time: e.target.value })}
                  />
                </div>
              )}
            </>
          ) : (
            <>
              <div className={styles.afGroup}>
                <div className={styles.afLbl}>每周几（可多选）</div>
                <div className={styles.afPills}>
                  {WEEKDAYS.map((d) => (
                    <button
                      key={d}
                      type="button"
                      className={
                        value.weekdays.includes(d)
                          ? `${styles.afPill} ${styles.afPillOn}`
                          : styles.afPill
                      }
                      onClick={() => toggleDay(d)}
                    >
                      {WEEKDAY_NAMES[d]}
                    </button>
                  ))}
                </div>
              </div>
              <div className={styles.afGroup}>
                <div className={styles.afLbl}>间隔</div>
                <div className={styles.afStepper}>
                  <input
                    className={styles.afNum}
                    inputMode="numeric"
                    value={Math.max(1, Math.round((parseFloat(value.intervalHours || "0") || 0) * 60))}
                    onChange={(e) => {
                      const mins = parseInt(e.target.value.replace(/\D/g, ""), 10);
                      if (!Number.isFinite(mins) || mins <= 0) return;
                      // 分钟 → 小时（后端契约 intervalHours 存小时数）
                      patch({ intervalHours: (mins / 60).toString() });
                    }}
                  />
                  <span className={styles.afStepperUnit}>分钟执行 1 次</span>
                </div>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}