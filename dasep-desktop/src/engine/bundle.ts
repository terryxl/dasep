/**
 * 前端 Bundle 装配入口（薄层）：装配核心下沉 dasep-common，此处 re-export 供桌面壳与单测使用。
 */
export { defineBundle, registry } from '@dasep-ai/common'
export type { Bundle } from '@dasep-ai/common'
