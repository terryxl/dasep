/**
 * 资料库模块 RPC hook（dasep-knowledge channel）。
 * 调用失败抛 DshRpcError（code/message/details），由 UI 层 catch 呈现。
 * 类型与 backend knowledge.types.ts 对齐；方法常量与 backend knowledge-rpc.ts 同源。
 */
import { useMemo } from "react";
import { createDshRpc } from "dasep-common/rpc";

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
} as const;

export type KnowledgeKind = "doc" | "sheet" | "skill" | "prompt";
export type KnowledgeGroupId = "mine" | "team";

/** wire 形状：分组 / 空间 / 条目（对齐 backend）。 */
export interface KnowledgeGroupWire {
  groupId: KnowledgeGroupId;
  title: string;
  icon: string;
  sort: number;
}
export interface KnowledgeSpaceWire {
  spaceId: string;
  name: string;
  groupId: KnowledgeGroupId;
  sort: number;
}
export interface KnowledgeItemWire {
  itemId: string;
  title: string;
  kind: KnowledgeKind;
  spaceId: string;
  local: boolean;
  owner: string;
  updated: number;
  createdAt: number;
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
        rpc.call<KnowledgeGroupWire[]>(KNOWLEDGE_METHODS.groupList, { args: {} }),
      spaceList: () =>
        rpc.call<KnowledgeSpaceWire[]>(KNOWLEDGE_METHODS.spaceList, { args: {} }),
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
    }),
    [rpc],
  );
}
