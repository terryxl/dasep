/**
 * 装配器（薄层）：装配逻辑在 dasep-common（纯 TS），此处映射为 createApp 并导出失败页。
 */
export { assembleBundles as createApp } from 'dasep-common'
export type { AssembleResult } from 'dasep-common'
export { AssemblyError } from './AssemblyError'
