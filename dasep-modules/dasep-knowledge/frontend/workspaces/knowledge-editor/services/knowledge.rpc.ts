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
  ingestImportFile: `${KNOWLEDGE_CHANNEL}/ingest/importFile`,
} as const;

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
      /** 手动上传落盘：复制源文件 → local/ 副本 + 摄取 + 写 file_path。 */
      importFile: (sourcePath: string) =>
        rpc.call<{ imported: boolean; dest: string; chunks: number; itemId: string | null }>(
          KNOWLEDGE_METHODS.ingestImportFile,
          { args: { sourcePath } },
        ),
    }),
    [rpc],
  );
}
