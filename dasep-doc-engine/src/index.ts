/**
 * dasep-doc-engine —— 文档解析 Node 实现包。
 *
 * **加载即注册**：import 本包即把 `ParserKind='node'` 的实现注册进
 * `dasep-common` 的解析器注册表；`doc-pipeline` 用 `createDocumentParser({ kind })`
 * 即可取到（kind 可配置切换，python 增强后接，同接口）。
 *
 * 与 `dasep-storage/src/vector` **零重叠**：本包只负责「文档 → markdown 中间态」，
 * 向量存储/检索 / embedding 向量化均不在本包。
 */

import { registerDocumentParser } from '@dasep-ai/common'
import { NodeDocumentParser } from './node-parser.ts'

// 加载即注册 node 实现
registerDocumentParser('node', () => new NodeDocumentParser())

export { NodeDocumentParser } from './node-parser.ts'
export { htmlToMarkdown } from './parsers/html-to-md.ts'
