/**
 * 知识库领域契约（dasep-knowledge backend）。
 *
 * 类型**单一真源**在 dasep-common（src/knowledge/knowledge.types.ts），前后端共用。
 * 本文件只做再导出，保持既有 `./knowledge.types.js` 的 import 面不变。
 */
export {
  type KnowledgeKind,
  type KnowledgeGroupId,
  type KnowledgeGroup,
  type KnowledgeSpace,
  type KnowledgeItem,
  type KnowledgeItemInput,
  type KnowledgeItemWire,
  KNOWLEDGE_KINDS,
} from '@dasep-ai/common'
