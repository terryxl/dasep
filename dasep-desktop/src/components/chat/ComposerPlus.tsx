import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ICONS } from "../icons";
import home from "../../styles/home.module.scss";

const ITEMS: { icon: string; label: string }[] = [
  { icon: "pencil", label: "模式" },
  { icon: "bolt", label: "技能" },
  { icon: "link", label: "连接器" },
];

/** 聊天窗口加号工具 + 弹出层（模式 / 技能 / 连接器）。
 *  弹层用 Portal 挂到 body 并 fixed 定位，绕开 .composer 的 overflow:hidden 裁剪。 */
export default function ComposerPlus() {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const btnRef = useRef<HTMLDivElement>(null);

  // 打开期间：点击外部 / Esc 关闭
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (btnRef.current && !btnRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("click", onDoc);
    window.addEventListener("keydown", onEsc);
    return () => {
      document.removeEventListener("click", onDoc);
      window.removeEventListener("keydown", onEsc);
    };
  }, [open]);

  const toggle = () => {
    if (open) {
      setOpen(false);
      return;
    }
    const r = btnRef.current?.getBoundingClientRect();
    if (r) setPos({ top: r.top, left: r.left });
    setOpen(true);
  };

  return (
    <>
      <div
        className={home.toolPlus}
        id="plusTool"
        ref={btnRef}
        title="模式 · 技能 · 连接器"
        onClick={toggle}
      >
        {ICONS["plus"]}
      </div>
      {open &&
        pos &&
        createPortal(
          <div
            className={home.plusPop}
            style={{ top: pos.top, left: pos.left }}
            onClick={(e) => e.stopPropagation()}
          >
            {ITEMS.map((it) => (
              <div className={home.pi} key={it.label}>
                {ICONS[it.icon]}
                {it.label}
                <span className={home.arr}>▸</span>
              </div>
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}