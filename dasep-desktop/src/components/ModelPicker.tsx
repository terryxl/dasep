import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { models } from "../../data/home";
import { ICONS, IconCaret } from "./icons";
import home from "../styles/home.module.scss";

/** 模型选择：工具条最右（原「Enter 发送」位置）。
 *  触发按钮 = 图标 + 模型名称（最多 4 字宽，超出隐藏）；
 *  点击在右上方弹出：上方模型列表（最多显示 5 个，超出滚动），下方固定「配置自定义模型」。
 *  弹层用 Portal 挂到 body 并 fixed 定位，绕开 .composer 的 overflow:hidden 裁剪。 */
export default function ModelPicker() {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; right: number } | null>(null);
  const [selected, setSelected] = useState(models[0].id);
  const btnRef = useRef<HTMLDivElement>(null);
  const cur = models.find((m) => m.id === selected) ?? models[0];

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
    if (r) setPos({ top: r.top, right: window.innerWidth - r.right });
    setOpen(true);
  };

  return (
    <>
      <div
        className={
          open ? `${home.tool} ${home.modelTool} ${home.open}` : `${home.tool} ${home.modelTool}`
        }
        id="modelTool"
        ref={btnRef}
        title={`当前模型：${cur.label}`}
        onClick={toggle}
      >
        {ICONS[cur.icon]}
        <span className={home.modelName}>{cur.label}</span>
        <IconCaret />
      </div>
      {open &&
        pos &&
        createPortal(
          <div
            className={home.modelPop}
            style={{ top: pos.top, right: pos.right }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className={home.modelList}>
              {models.map((m) => (
                <div
                  className={m.id === selected ? `${home.mi} ${home.on}` : home.mi}
                  key={m.id}
                  onClick={() => {
                    setSelected(m.id);
                    setOpen(false);
                  }}
                >
                  {ICONS[m.icon]}
                  <span className={home.miName}>{m.label}</span>
                </div>
              ))}
            </div>
            <div className={home.modelCfg} onClick={() => setOpen(false)}>
              {ICONS["gear"]}
              <span>配置自定义模型</span>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
