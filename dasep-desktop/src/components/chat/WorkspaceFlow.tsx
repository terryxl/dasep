/**
 * WorkspaceFlow —— 「工作空间」浮层 + 建项目/目录浏览器/原生选择器蒙层的**共享成套组件**。
 *
 * 聊天窗底栏与设置·通用页共用它：调用方只负责渲染各自的触发按钮（样式两处不同），
 * 并维护浮层开关；浮层、创建项目弹窗、目录浏览器、选择器蒙层都在这里按时机自动挂载。
 * 状态全部来自 `useWorkspace()`（模块级单例）——一处改，两处同时刷新。
 *
 * zIndex：聊天窗里浮层默认 200 足够；设置在 Overlay（z=900）之上时传更高值（如 950）。
 */

import Overlay from "../Overlay";
import WorkspacePicker from "./WorkspacePicker";
import type { WorkspacePickerPlacement } from "./WorkspacePicker";
import CreateProjectDialog from "./CreateProjectDialog";
import DirectoryBrowser from "./DirectoryBrowser";
import { useWorkspace, type WorkspaceScope } from "../../hooks/useWorkspace";
import { useEffect } from "react";

interface Props {
  /** 锚点按钮（浮层定位于其正上方）。 */
  anchor: HTMLElement | null
  /** 当前会话 id（聊天窗传入，用于会话级工作空间切换落库 dasep_session_meta；未传=首页/设置页）。 */
  sessionId?: string | null
  /** 浮层开关。 */
  open: boolean
  onOpenChange: (open: boolean) => void
  /**
   * 作用域：`session`（默认，聊天窗）= 只改当前会话的工作空间，不落盘、不影响默认；
   * `default`（设置·通用）= 改默认工作空间并持久化。
   */
  scope?: WorkspaceScope
  /** 浮层层级；聊天窗用默认，设置弹窗（蒙层 900）里传更高值。 */
  zIndex?: number
  /**
   * 浮层定位；设置弹窗内传 `top-left` 钉在视口左上角，避免顶出上沿出界。
   * @default 'above' —— 浮在锚点按钮正上方（聊天窗底栏）。
   */
  placement?: WorkspacePickerPlacement
}

export default function WorkspaceFlow({ anchor, open, onOpenChange, scope = "session", zIndex, placement, sessionId }: Props) {
  const {
    workspaces,
    current,
    default: defaultWs,
    selectPath,
    setDefaultPath,
    openCreate,
    pickFolder,
    refresh,
    createOpen,
    createName,
    createPath,
    setCreateName,
    submitCreate,
    closeCreate,
    browseMode,
    listing,
    busy,
    error,
    picking,
    openPath,
    closeBrowser,
    createFolder,
    confirmPath,
  } = useWorkspace(sessionId);

  // 每次打开浮层都重新拉取最新工作空间列表（注册表可能已被别处增删，
  // 单例只在创建/选择后刷新，打开时若用缓存会显示过期数据）。
  useEffect(() => {
    if (open) void refresh();
  }, [open, refresh]);

  // 对号标记跟随当前作用域：聊天窗看 current，设置页看 default。
  const markedPath = scope === "default" ? (defaultWs?.path ?? null) : (current?.path ?? null);

  return (
    <>
      {open && (
        <WorkspacePicker
          anchor={anchor}
          items={workspaces}
          currentPath={markedPath}
          zIndex={zIndex}
          placement={placement}
          onClose={() => onOpenChange(false)}
          onSelect={(path) => {
            if (scope === "default") setDefaultPath(path);
            else selectPath(path);
            onOpenChange(false);
          }}
          onCreateNew={() => {
            onOpenChange(false);
            openCreate();
          }}
          onCreatePick={() => {
            onOpenChange(false);
            void pickFolder("pick", scope);
          }}
        />
      )}
      {/* 创建项目弹窗（项目名称 + 本地工作目录）。目录浏览器打开时它让位，
          关闭浏览器后再回来，已填内容保留。 */}
      {createOpen && !browseMode && (
        <CreateProjectDialog
          name={createName}
          path={createPath}
          busy={busy}
          error={error}
          onName={setCreateName}
          onPickFolder={() => void pickFolder("create", scope)}
          onSubmit={() => void submitCreate(scope)}
          onClose={closeCreate}
        />
      )}
      {/* 系统原生文件夹选择器打开期间：窗口点击已被系统挡住，但页面本身没被压住，
          补一层蒙层与自绘弹层保持一致的观感。创建项目弹窗自带蒙层时不再叠第二层。 */}
      {picking && !createOpen && <Overlay />}
      {/* 页面内目录浏览器（自绘模态层）：只在系统原生文件夹选择器不可用时兜底——
          原生窗口由 DSH 后端另起子进程打开、与我们的窗口无属主关系，不是模态，
          点页面就会被盖住。browse 能力不开任何窗口，背景真正锁死。 */}
      {browseMode && (
        <DirectoryBrowser
          listing={listing}
          mode={browseMode}
          busy={busy}
          error={error}
          onGo={openPath}
          onCreateFolder={createFolder}
          onConfirmPath={(path) => void confirmPath(path, scope)}
          onClose={closeBrowser}
        />
      )}
    </>
  );
}