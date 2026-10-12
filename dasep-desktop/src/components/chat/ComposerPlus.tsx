import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ICONS } from "../icons";
import { useWorkspace } from "../../hooks/useWorkspace";
import { pickFilesNative } from "../../lib/nativeFilePicker.ts";
import home from "../../styles/home.module.scss";

const ITEMS: { icon: string; label: string }[] = [
  { icon: "pencil", label: "模式" },
  { icon: "bolt", label: "技能" },
  { icon: "link", label: "连接器" },
];

/** 聊天窗口加号工具 + 弹出层（上传文件或图片 / 模式 / 技能 / 连接器）。
 *  弹层用 Portal 挂到 body 并 fixed 定位，绕开 .composer 的 overflow:hidden 裁剪。 */
export default function ComposerPlus({
  onPickFiles,
}: {
  /** 选好文件/图片后回调（交给上层暂存为待发送附件）。缺省时不显示「上传」项。 */
  onPickFiles?: (files: File[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const btnRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  // 系统文件选择器的「起始目录」= 当前工作空间（会话级指针）；未选则回落到「默认工作空间」，
  // 两者都没有时不传（由对话框用系统默认目录）。useWorkspace 是模块级单例，重复订阅无副作用。
  const { currentPath, defaultPath: defaultWorkspace } = useWorkspace();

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

  /**
   * 点「上传文件或图片」：先收弹层，再拉系统文件选择窗口。
   *
   * 桌面壳内走原生 dialog（`plugin:dialog|open`）——它会带上 `defaultPath`，把对话框
   * 起始目录定位到当前工作空间；浏览器环境（或缺 dialog 插件）回退到 `<input type=file>`
   * （该控件出于安全无法指定起始目录，属预期降级）。
   */
  const pickUpload = async () => {
    setOpen(false);
    if (!onPickFiles) return;
    const picked = await pickFilesNative(currentPath ?? defaultWorkspace);
    if (picked === undefined) {
      fileRef.current?.click();
      return;
    }
    if (picked.length > 0) onPickFiles(picked.map((p) => p.file));
  };

  return (
    <>
      <div
        className={home.toolPlus}
        id="plusTool"
        ref={btnRef}
        title="上传文件 · 模式 · 技能 · 连接器"
        onClick={toggle}
      >
        {ICONS["plus"]}
      </div>
      {/* 浏览器回退用的隐藏文件控件：原生 dialog 不可用时才由 pickUpload 触发。 */}
      <input
        ref={fileRef}
        type="file"
        multiple
        style={{ display: "none" }}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          if (files.length > 0) onPickFiles?.(files);
          e.target.value = ""; // 复位，允许再次选择同一文件
        }}
      />
      {open &&
        pos &&
        createPortal(
          <div
            className={home.plusPop}
            style={{ top: pos.top, left: pos.left }}
            onClick={(e) => e.stopPropagation()}
          >
            {onPickFiles && (
              <>
                <div className={home.pi} onClick={() => void pickUpload()}>
                  {ICONS["upload"]}
                  上传文件或图片
                </div>
                <div className={home.piDivider} />
              </>
            )}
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
