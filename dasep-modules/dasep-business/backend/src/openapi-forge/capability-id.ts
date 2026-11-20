/**
 * 能力 id 的 backend 侧引用（实现只有一份，在 `dasep-storage/src/forge/capability-id.ts`）。
 *
 * 为什么不在 backend 里另写一份：backend 编译 op、desktop 审批闸门、表单能力三处都要用，
 * 各写一份必然漂开 —— 上一轮"三套 id 互不相认"就是这么来的。
 */
export {
  CAPABILITY_KIND_SET,
  OP_CAPABILITY_KINDS,
  capabilityIdOf,
  parseCapabilityId,
  capabilityIdFromToolName,
  operationVerbOf,
  defaultRiskOf,
  type CapabilityKind,
  type ParsedCapabilityId,
} from '@dasep-ai/storage'
