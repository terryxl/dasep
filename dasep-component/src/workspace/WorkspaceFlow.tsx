/**
 * WorkspaceFlow —— 「工作空间」浮层 + 建项目/目录浏览器/原生选择器蒙层的**共享成套组件**。
 *
 * 聊天窗底栏与设置·通用页共用它：调用方只负责渲染各自的触发按钮（样式两处不同），
 * 并维护浮层开关；浮层、创建项目弹窗、目录浏览器、选择器蒙层都在这里按时机自动挂载。
 * 状态全部来自 `useWorkspace()`（模块级单例）——一处改，两处同时刷新。
 *
 * zIndex：聊天窗里浮层默认 200 足够；设置在 Overlay（z=900）之上时传更高值（如 950）。
 */

import Overlay from '../components/Overlay.tsx'
import { useWorkspace, type WorkspaceScope } from '../hooks/useWorkspace.ts'
import type { SessionScope } from '../chat-view/store/sessionStateStore.ts'
import { getWorkspaceHost, workspacePathKey, errorFields, type WorkspaceView } from '../hooks/workspaceHost.ts'
import WorkspacePicker from "./WorkspacePicker";
import type { WorkspacePickerPlacement } from "./WorkspacePicker";
import CreateProjectDialog from "./CreateProjectDialog";
import DirectoryBrowser from "./DirectoryBrowser";
import { getDefaultLogger } from "@dasep-ai/common";
import { useEffect, useMemo } from "react";

const log = getDefaultLogger("dasep-ui.workspace");

interface Props {
  /** 锚点按钮（浮层定位于其正上方）。 */
  anchor: HTMLElement | null
  /** 当前会话 id（聊天窗传入，用于会话级工作空间切换落库 dasep_session_meta；未传=首页/设置页）。 */
  sessionId?: string | null
  /** 窗口归属（主任务对话 / 员工单聊 / 群聊），决定会话状态实例；默认 main。 */
  conversationScope?: SessionScope
  /** 浮层开关。 */
  open: boolean
  onOpenChange: (open: boolean) => void
  /**
   * 作用域：`session`（默认，聊天窗）= 只改当前会话的工作空间，不落盘、不影响默认；
   * `default`（设置·通用）= 改默认工作空间并持久化。
   *
   * 提供 `onSelectPath`（纯选择）时本字段被忽略——见下。
   */
  scope?: WorkspaceScope
  /** 浮层层级；聊天窗用默认，设置弹窗（蒙层 900）里传更高值。 */
  zIndex?: number
  /**
   * 浮层定位；设置弹窗内传 `top-left` 钉在视口左上角，避免顶出上沿出界。
   * @default 'above' —— 浮在锚点按钮正上方（聊天窗底栏）。
   */
  placement?: WorkspacePickerPlacement
  /**
   * 「纯选择」模式（自动化创建等工作空间表单字段用）：
   * 提供时，历史项选择 / 新建项目 / 选本地文件夹 都**只把选中的目录路径回传**给此回调，
   * 不落会话指针（session）、不持久化默认工作空间（default）——避免污染聊天窗/全局默认。
   * 此时 `scope` 被忽略；浮层对号由 `currentPath` 控制（不传则标当前作用域值）。
   */
  onSelectPath?: (path: string) => void
  /**
   * 浮层列表里「当前项」的对号路径（纯选择模式下传入表单已选值）。
   * 不传时按 scope 回落到 default/current 指针。
   */
  currentPath?: string | null
}

export default function WorkspaceFlow({ anchor, open, onOpenChange, scope = "session", zIndex, placement, sessionId, conversationScope = "main", onSelectPath, currentPath }: Props) {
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
  } = useWorkspace(sessionId, conversationScope);

  // 纯选择模式：回调提供时，所有选中/新建动作只回传 path，不动会话指针、不持久化默认。
  const pure = typeof onSelectPath === "function";

  // 每次打开浮层都重新拉取最新工作空间列表（注册表可能已被别处增删，
  // 单例只在创建/选择后刷新，打开时若用缓存会显示过期数据）。
  useEffect(() => {
    if (open) void refresh();
  }, [open, refresh]);

  // 列表 = DSH 注册表 + **设置·默认工作空间**（config.yml defaultWorkspace，可能未在注册表
  // 登记过）。默认工作空间是用户显式配置的、应始终可见可选——否则会出现「明明配了默认
  // 工作空间，浮层里却没有 / 显示未选择」。
  const items = useMemo(() => {
    const list: WorkspaceView[] = [];
    const def = defaultWs;
    if (def && !workspaces.some((w) => workspacePathKey(w.path) === workspacePathKey(def.path))) {
      const name = def.path.split(/[\\/]/).filter(Boolean).pop() ?? def.path;
      list.push({
        workspaceId: def.workspaceId ?? "",
        path: def.path,
        title: def.name ?? name,
        sessionIds: [],
        createdAt: "",
        updatedAt: "",
      });
    }
    for (const w of workspaces) list.push(w);
    return list;
  }, [workspaces, defaultWs]);

  // 对号标记：纯选择模式由外部 currentPath 决定（自动化表单已选值）；否则按 scope 标指针。
  const markedPath =
    currentPath !== undefined
      ? currentPath
      : scope === "default"
        ? (defaultWs?.path ?? null)
        : (current?.path ?? null);

  // 纯选择：选本地文件夹 → 登记为工作空间（后端去重）并回传 path，不改指针。
  async function handlePurePick(): Promise<void> {
    const p = await getWorkspaceHost().pickFolderNative();
    if (!p) return;
    try {
      const view = await getWorkspaceHost().rpc.createWorkspace(p);
      onSelectPath!(view.path);
      log.info("纯选择模式：登记工作空间成功", {
        op: "create",
        where: "workspace/WorkspaceFlow.tsx#handlePurePick",
        fields: { path: view.path },
      });
    } catch (e) {
      log.error("纯选择模式：登记工作空间失败", {
        op: "create",
        where: "workspace/WorkspaceFlow.tsx#handlePurePick",
        fields: errorFields(e, { path: p }),
      });
    }
  }

  // 纯选择：提交创建项目（在所选目录下 mkdir 同名子目录 → 登记）并回传新目录 path。
  async function handlePureSubmit(): Promise<void> {
    const name = createName.trim();
    const parent = createPath;
    if (!name || !parent || busy) return;
    try {
      const dir = await getWorkspaceHost().rpc.createDirectory(parent, name);
      const view = await getWorkspaceHost().rpc.createWorkspace(dir, name);
      onSelectPath!(view.path);
      closeCreate();
      log.info("纯选择模式：创建项目成功", {
        op: "add",
        where: "workspace/WorkspaceFlow.tsx#handlePureSubmit",
        fields: { parent, name, dir },
      });
    } catch (e) {
      log.error("纯选择模式：创建项目失败", {
        op: "add",
        where: "workspace/WorkspaceFlow.tsx#handlePureSubmit",
        fields: errorFields(e, { parent, name }),
      });
    }
  }

  return (
    <>
      {open && (
        <WorkspacePicker
          anchor={anchor}
          items={items}
          currentPath={markedPath}
          zIndex={zIndex}
          placement={placement}
          onClose={() => onOpenChange(false)}
          onSelect={(path) => {
            if (pure) onSelectPath(path);
            else if (scope === "default") setDefaultPath(path);
            else selectPath(path);
            onOpenChange(false);
          }}
          onCreateNew={() => {
            onOpenChange(false);
            openCreate();
          }}
          onCreatePick={() => {
            onOpenChange(false);
            if (pure) void handlePurePick();
            else void pickFolder("pick", scope);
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
          onSubmit={() => {
            if (pure) void handlePureSubmit();
            else void submitCreate(scope);
          }}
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