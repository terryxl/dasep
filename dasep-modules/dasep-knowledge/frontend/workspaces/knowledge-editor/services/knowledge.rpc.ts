/**
 * 知识库模块 RPC hook（dasep-knowledge channel）。
 * 调用失败抛 DshRpcError（code/message/details），由 UI 层 catch 呈现。
 * 类型与 backend knowledge.types.ts 对齐；方法常量与 backend knowledge-rpc.ts 同源。
 */
import { useMemo } from "react";
import { createDshRpc } from "@dasep-ai/common";
import type {
  KnowledgeKind,
  KnowledgeGroupId,
  KnowledgeGroup,
  KnowledgeSpace,
  KnowledgeItemWire,
} from "@dasep-ai/common";

export const KNOWLEDGE_CHANNEL = "dasep-knowledge" as const;
export const KNOWLEDGE_NS = "knowledge" as const;

export const KNOWLEDGE_METHODS = {
  groupList: `${KNOWLEDGE_CHANNEL}/${KNOWLEDGE_NS}/groupList`,
  spaceList: `${KNOWLEDGE_CHANNEL}/${KNOWLEDGE_NS}/spaceList`,
  itemListBySpace: `${KNOWLEDGE_CHANNEL}/${KNOWLEDGE_NS}/itemListBySpace`,
  itemListLocal: `${KNOWLEDGE_CHANNEL}/${KNOWLEDGE_NS}/itemListLocal`,
  itemListRecent: `${KNOWLEDGE_CHANNEL}/${KNOWLEDGE_NS}/itemListRecent`,
  itemListAll: `${KNOWLEDGE_CHANNEL}/${KNOWLEDGE_NS}/itemListAll`,
  itemGet: `${KNOWLEDGE_CHANNEL}/${KNOWLEDGE_NS}/itemGet`,
  itemCreate: `${KNOWLEDGE_CHANNEL}/${KNOWLEDGE_NS}/itemCreate`,
  itemRename: `${KNOWLEDGE_CHANNEL}/${KNOWLEDGE_NS}/itemRename`,
  itemRemove: `${KNOWLEDGE_CHANNEL}/${KNOWLEDGE_NS}/itemRemove`,
  // 目录驱动（真实 local 目录）：扫描 / 新建 / 重命名 / 删除
  dirTree: `${KNOWLEDGE_CHANNEL}/${KNOWLEDGE_NS}/dirTree`,
  dirCreate: `${KNOWLEDGE_CHANNEL}/${KNOWLEDGE_NS}/dirCreate`,
  dirRename: `${KNOWLEDGE_CHANNEL}/${KNOWLEDGE_NS}/dirRename`,
  dirRemove: `${KNOWLEDGE_CHANNEL}/${KNOWLEDGE_NS}/dirRemove`,
  // 在线编辑（md）：读取 / 写回文件内容
  dirReadFile: `${KNOWLEDGE_CHANNEL}/${KNOWLEDGE_NS}/dirReadFile`,
  dirWriteFile: `${KNOWLEDGE_CHANNEL}/${KNOWLEDGE_NS}/dirWriteFile`,
  // 用系统默认程序打开文件（点击列表标题）
  dirOpenExternal: `${KNOWLEDGE_CHANNEL}/${KNOWLEDGE_NS}/dirOpenExternal`,
  // 在系统文件管理器中定位文件（「打开所在文件夹」）
  dirRevealInFolder: `${KNOWLEDGE_CHANNEL}/${KNOWLEDGE_NS}/dirRevealInFolder`,
  ingestImportFile: `${KNOWLEDGE_CHANNEL}/ingest/importFile`,
  // 拖拽落盘：按内容写入 local/<parentRel>/ + 摄取 + 写 file_path
  ingestImportBuffer: `${KNOWLEDGE_CHANNEL}/ingest/importBuffer`,
} as const;

/** 目录驱动 wire：文件条目（kind 已由后端推断）。 */
export interface DirFileWire {
  relPath: string;
  name: string;
  kind: string;
  mtime: number;
  size: number;
  /** 宿主机绝对路径（「添加到任务」→ 聊天输入框附件引用用）。 */
  hostPath: string;
}

/** 目录驱动 wire：一级子目录（=「我的空间」下的空间）。 */
export interface DirNodeWire {
  relPath: string;
  name: string;
  mtime: number;
}

/** 目录驱动 wire：一次扫描整包。 */
export interface DirTreeWire {
  root: string;
  dirs: DirNodeWire[];
  files: DirFileWire[];
}

export interface RpcAck {
  ok: true;
}

/** 左侧选区：最近 / 本地产物 / 分组 / 空间。 */
export type LibZone = "recent" | "local" | "space" | "group";

export interface LibActive {
  zone: LibZone;
  spaceId?: string;
  groupId?: string;
}

export function useKnowledgeRpc() {
  const rpc = useMemo(() => createDshRpc(), []);
  return useMemo(
    () => ({
      groupList: () =>
        rpc.call<KnowledgeGroup[]>(KNOWLEDGE_METHODS.groupList, { args: {} }),
      spaceList: () =>
        rpc.call<KnowledgeSpace[]>(KNOWLEDGE_METHODS.spaceList, { args: {} }),
      itemListBySpace: (spaceId: string) =>
        rpc.call<KnowledgeItemWire[]>(KNOWLEDGE_METHODS.itemListBySpace, { args: { spaceId } }),
      itemListLocal: () =>
        rpc.call<KnowledgeItemWire[]>(KNOWLEDGE_METHODS.itemListLocal, { args: {} }),
      itemListRecent: (limit = 50) =>
        rpc.call<KnowledgeItemWire[]>(KNOWLEDGE_METHODS.itemListRecent, { args: { limit } }),
      itemListAll: () =>
        rpc.call<KnowledgeItemWire[]>(KNOWLEDGE_METHODS.itemListAll, { args: {} }),
      itemRename: (itemId: string, title: string) =>
        rpc.call<RpcAck>(KNOWLEDGE_METHODS.itemRename, { args: { itemId, title } }),
      itemRemove: (itemId: string) =>
        rpc.call<RpcAck>(KNOWLEDGE_METHODS.itemRemove, { args: { itemId } }),
      // ── 目录驱动（真实 local 目录）──
      dirTree: () => rpc.call<DirTreeWire>(KNOWLEDGE_METHODS.dirTree, { args: {} }),
      dirCreate: (parentRel: string, name: string, type: "folder" | "doc" | "sheet") =>
        rpc.call<{ relPath: string }>(KNOWLEDGE_METHODS.dirCreate, { args: { parentRel, name, type } }),
      dirRename: (relPath: string, isDir: boolean, newName: string) =>
        rpc.call<{ relPath: string }>(KNOWLEDGE_METHODS.dirRename, { args: { relPath, isDir, newName } }),
      dirRemove: (relPath: string, isDir: boolean) =>
        rpc.call<RpcAck>(KNOWLEDGE_METHODS.dirRemove, { args: { relPath, isDir } }),
      // 在线编辑（md）：读取 / 写回文件内容
      dirReadFile: (relPath: string) =>
        rpc.call<{ relPath: string; name: string; mtime: number; content: string }>(
          KNOWLEDGE_METHODS.dirReadFile,
          { args: { relPath } },
        ),
      dirWriteFile: (relPath: string, content: string) =>
        rpc.call<{ relPath: string; name: string; mtime: number; hostPath: string }>(
          KNOWLEDGE_METHODS.dirWriteFile,
          { args: { relPath, content } },
        ),
      /** 用系统默认程序打开文件（Windows start）。 */
      dirOpenExternal: (relPath: string) =>
        rpc.call<{ ok: true; hostPath: string }>(KNOWLEDGE_METHODS.dirOpenExternal, { args: { relPath } }),
      /** 在系统文件管理器中定位文件（Windows explorer /select）。 */
      dirRevealInFolder: (relPath: string) =>
        rpc.call<{ ok: true; hostPath: string }>(KNOWLEDGE_METHODS.dirRevealInFolder, { args: { relPath } }),
      /** 手动上传落盘：复制源文件 → local/ 副本 + 摄取 + 写 file_path。 */
      importFile: (sourcePath: string) =>
        rpc.call<{ imported: boolean; dest: string; chunks: number; itemId: string | null }>(
          KNOWLEDGE_METHODS.ingestImportFile,
          { args: { sourcePath } },
        ),
      /** 拖拽落盘：按内容写入 local/<parentRel>/ + 摄取 + 写 file_path（data 为 base64）。 */
      importBuffer: (parentRel: string, name: string, data: string) =>
        rpc.call<{ imported: boolean; dest: string; chunks: number; itemId: string | null }>(
          KNOWLEDGE_METHODS.ingestImportBuffer,
          { args: { parentRel, name, data } },
        ),
    }),
    [rpc],
  );
}
