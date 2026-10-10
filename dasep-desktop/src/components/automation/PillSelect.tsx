import { useEffect, useRef, useState } from "react";
import { ICONS } from "../icons";
import { useAnchoredPopup } from "./useAnchoredPopup";
import styles from "../../styles/automation.module.scss";

export interface PillOption {
  value: string;
  label: string;
}

/**
 * PillSelect —— 深色自定义下拉（代替原生 <select>）。
 *
 * 原生 select 在 Windows 上是系统浅色弹出菜单，无法与深色主题统一，因此用小型锚定面板
 * 替代：按钮与「执行时间」输入框同高同宽、下拉图标靠右；弹出层的宽度 = 按钮宽度、
 * 背景与输入框背景一致。点外部 / Esc / 选中即收起。
 */
export default function PillSelect({
  options,
  value,
  onChange,
}: {
  options: PillOption[];
  value: string;
  onChange: (v: string) => void;
}) {
  const btnRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const { popupRef, popupStyle } = useAnchoredPopup(
    open,
    btnRef,
    () => setOpen(false),
    { dir: "down", align: "left" },
  );

  // 弹出层宽度与触发按钮（输入框）等宽
  const [popWidth, setPopWidth] = useState<number>();
  useEffect(() => {
    if (open && btnRef.current) setPopWidth(btnRef.current.offsetWidth);
  }, [open]);

  const label = options.find((o) => o.value === value)?.label ?? value;

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={styles.afSelectBtn}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className={styles.afSelectVal}>{label}</span>
        {ICONS["down"]}
      </button>

      {open && (
        <div
          ref={popupRef}
          className={styles.afSelectPop}
          style={{ ...popupStyle, width: popWidth }}
          role="listbox"
        >
          {options.map((o) => (
            <div
              key={o.value}
              role="option"
              aria-selected={o.value === value}
              className={
                o.value === value
                  ? `${styles.afSelectOpt} ${styles.afSelectOptOn}`
                  : styles.afSelectOpt
              }
              onClick={() => {
                onChange(o.value);
                setOpen(false);
              }}
            >
              {o.label}
            </div>
          ))}
        </div>
      )}
    </>
  );
}