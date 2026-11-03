import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { SessionChatMode } from "@dasep-ai/common";
import { getDefaultLogger, sanitizeValue } from '@dasep-ai/common'
import { errorFields } from '../../services/log.ts'
const log = getDefaultLogger("dasep-ui.composer-plus")
import { ICONS, useWorkspace } from '@dasep-ai/component'
import { pickFilesNative } from "../../lib/nativeFilePicker.ts";
import home from "../../styles/home.module.scss";

const ITEMS: { icon: string; label: string }[] = [
  { icon: "pencil", label: "模式" },
  { icon: "bolt", label: "技能" },
  { icon: "link", label: "连接器" },
];

/**
 * 「模式」子菜单的两项（一行一项）。
 *
 * `tip` 是悬停提示：用一句话讲清「这个模式到底给不给工具、要不要授权」——
 * 用户在这里做的是**能力开关**的决定，措辞不能含糊（「仅聊天」最容易让人以为只是换了个话术）。
 */
const CHAT_MODE_ITEMS: { id: SessionChatMode; icon: string; label: string; tip: string }[] = [
  {
    id: "chat",
    icon: "chat",
    label: "仅聊天",
    tip: "只对话：不调用任何工具，不读写文件、不执行命令、不查询业务表，也不会弹出授权确认。",
  },
  {
    id: "task",
    icon: "bolt",
    label: "任务模式",
    tip: "可以使用工具完成任务（读写文件、执行命令、查询业务表单等），权限由下方「授权」档位控制。",
  },
];

/** 模式的中文短名（工具条 / 弹层右侧显示）。 */
const MODE_SHORT: Record<SessionChatMode, string> = { chat: "聊天", task: "任务" };

/** 聊天窗口加号工具 + 弹出层（上传文件或图片 / 模式 / 技能 / 连接器）。
 *  弹层用 Portal 挂到 body 并 fixed 定位，绕开 .composer 的 overflow:hidden 裁剪。 */
export default function ComposerPlus({
  onPickFiles,
  chatMode = "task",
  onChatModeChange,
}: {
  /** 选好文件/图片后回调（交给上层暂存为待发送附件）。缺省时不显示「上传」项。 */
  onPickFiles?: (files: File[]) => void;
  /** 当前会话模式（仅聊天 / 任务）；模式子菜单用它打勾、行尾显示短名。 */
  chatMode?: SessionChatMode;
  /** 选模式回调；缺省时「模式」行只显示当前值、不展开子菜单（理论上不会缺）。 */
  onChatModeChange?: (mode: SessionChatMode) => void;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const btnRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  /** 「模式」子菜单（悬停展开）：相对主弹层的右侧，跟着被悬停的那一行定位。 */
  const [modeSub, setModeSub] = useState<{ top: number; left: number } | null>(null);
  /** 收起子菜单的延时句柄：鼠标从「模式」行移进子菜单时要取消它，否则一路进不去。 */
  const subCloseTimer = useRef<number | null>(null);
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
      if (e.key === "Escape") {
        setOpen(false);
        setModeSub(null);
      }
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
      setModeSub(null);
      return;
    }
    const r = btnRef.current?.getBoundingClientRect();
    if (r) setPos({ top: r.top, left: r.left });
    setOpen(true);
  };

  /** 打开「模式」子菜单：定位到被悬停那一行的右侧（超出视口则翻到左侧）。 */
  const openModeSub = (row: HTMLElement) => {
    if (!onChatModeChange) return;
    if (subCloseTimer.current !== null) {
      window.clearTimeout(subCloseTimer.current);
      subCloseTimer.current = null;
    }
    const r = row.getBoundingClientRect();
    const width = 184; // 与 .plus-pop 宽度一致（子菜单用同款弹层外观）
    const left = r.right + 6 + width > window.innerWidth ? r.left - width - 6 : r.right + 6;
    setModeSub({ top: Math.max(8, r.top - 5), left: Math.max(8, left) });
  };

  /** 延时收起子菜单（给鼠标从「模式」行挪到子菜单留出时间）。 */
  const scheduleCloseSub = () => {
    if (subCloseTimer.current !== null) window.clearTimeout(subCloseTimer.current);
    subCloseTimer.current = window.setTimeout(() => {
      subCloseTimer.current = null;
      setModeSub(null);
    }, 160);
  };

  /** 悬停其它行 → 立刻收起子菜单（不留一份挡在旁边的浮层）。 */
  const closeSubNow = () => {
    if (subCloseTimer.current !== null) {
      window.clearTimeout(subCloseTimer.current);
      subCloseTimer.current = null;
    }
    setModeSub(null);
  };

  // 组件卸载 / 弹层关闭时清掉未触发的定时器，避免对已卸载组件 setState。
  useEffect(() => {
    if (open) return;
    closeSubNow();
    return undefined;
  }, [open]);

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
            {ITEMS.map((it) =>
              it.label === "模式" ? (
                // 「模式」行：悬停展开右侧子菜单，行尾直接显示当前模式（聊天 / 任务）。
                <div
                  className={home.pi}
                  key={it.label}
                  title="选择本会话的模式：仅聊天（不调用任何工具）/ 任务模式（可用工具，按授权档位执行）"
                  onMouseEnter={(e) => openModeSub(e.currentTarget)}
                  onMouseLeave={scheduleCloseSub}
                >
                  {ICONS[it.icon]}
                  {it.label}
                  <span className={home.piVal}>{MODE_SHORT[chatMode]}</span>
                  <span className={home.arr}>▸</span>
                </div>
              ) : (
                <div className={home.pi} key={it.label} onMouseEnter={closeSubNow}>
                  {ICONS[it.icon]}
                  {it.label}
                  <span className={home.arr}>▸</span>
                </div>
              ),
            )}
          </div>,
          document.body,
        )}
      {/* 「模式」子菜单：主弹层右侧独立 portal（同样 fixed，避免被滚动容器裁掉）。
          鼠标在「模式」行与它之间移动时靠 scheduleCloseSub 的 160ms 宽限接住。 */}
      {open &&
        modeSub &&
        createPortal(
          <div
            className={home.plusSub}
            style={{ top: modeSub.top, left: modeSub.left }}
            onClick={(e) => e.stopPropagation()}
            onMouseEnter={() => {
              if (subCloseTimer.current !== null) {
                window.clearTimeout(subCloseTimer.current);
                subCloseTimer.current = null;
              }
            }}
            onMouseLeave={scheduleCloseSub}
          >
            {CHAT_MODE_ITEMS.map((it) => (
              <div
                className={chatMode === it.id ? `${home.pi} ${home.piActive}` : home.pi}
                key={it.id}
                title={it.tip}
                onClick={() => {
                  onChatModeChange?.(it.id);
                  setModeSub(null);
                  setOpen(false);
                }}
              >
                {ICONS[it.icon]}
                {it.label}
                {chatMode === it.id && <span className={home.piCheck}>✓</span>}
              </div>
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}
