/**
 * 插件市场 RPC 客户端 —— 与 `backend/src/plugin-market-rpc.ts` 同契约。
 *
 * ⚠️ 契约归属：channel / 方法常量 / DTO 只在本模块内（backend 与 frontend 各一份，靠模块内
 * 约定对齐），**不放进 dasep-common**——与本模块既有的 `workspaces/employees/services/employee.rpc.ts`
 * 同一手法。走 dasepRPC：`createDshRpc().call('<channel>/<ns>/<method>', { args })`。
 *
 * ## 为什么卸载在这里而不是走 DSH 闭环
 *
 * 见 backend 同名文件头：profile 的 node_modules 是 pnpm 9 建的，机上 pnpm 已到 12，
 * `virtual-store-dir-max-length` 的 Windows 默认值改了（120 → 60），DSH 的
 * `pluginManager.removeBundle` 每次都被 validateModules 拦下来。本模块的 `plugin/remove`
 * 自己 exec pnpm 并复刻建库时的配置，前端因此必须走本模块的 channel，而不是原来的
 * `dasep-plugins` 桥。
 */
import { createDshRpc, type MarketItemRecord } from '@dasep-ai/common'

/** RPC channel（与 backend EMPLOYEE_CHANNEL 同源，复用同一条 channel）。 */
export const PLUGIN_CHANNEL = 'dasep-employee' as const

/** 方法命名空间（与 backend `pluginChannelMethods` 的键前缀对齐）。 */
export const PLUGIN_NS = 'plugin' as const

/** 方法常量。 */
export const PLUGIN_METHODS = {
  listMarket: `${PLUGIN_CHANNEL}/${PLUGIN_NS}/listMarket`,
  setEnabled: `${PLUGIN_CHANNEL}/${PLUGIN_NS}/setEnabled`,
  remove: `${PLUGIN_CHANNEL}/${PLUGIN_NS}/remove`,
  /** 检视 spec（安装前预览；与 backend `plugin/inspect` 对齐）。 */
  inspect: `${PLUGIN_CHANNEL}/${PLUGIN_NS}/inspect`,
  /** 安装插件（与 backend `plugin/install` 对齐）。 */
  install: `${PLUGIN_CHANNEL}/${PLUGIN_NS}/install`,
} as const

/**
 * 「安装插件」入口卡的 id（模块私有约定）：后端 `plugin/listMarket` 恒把它放在列表首位，
 * 本模块的 card 组件按 id 识别，渲染成一张虚线加号卡 —— 列表由壳拉、壳按 record 铺卡片，
 * 模块想在同一张网格里给个入口，只能走这条约定。
 */
export const PLUGIN_INSTALL_ENTRY_ID = '__dasep.plugin.install__'

/**
 * 模块私有扩展字段：后端塞进 {@link MarketItemRecord}，壳**原样透传**（不挑字段）给本模块
 * 注册的 card / detail 组件。共享契约因此不必为插件再加字段。
 */
export interface PluginExtra {
  /** 版本号（卡片副标题用）。 */
  version?: string
  /** 是否启用。 */
  enabled?: boolean
  /** 是否允许卸载。 */
  removable?: boolean
  /** 是否为用户自己安装的（optional bundle 不可卸载）。 */
  installed?: boolean
  /** 加载失败诊断。 */
  error?: { code: string; diagnostic?: string }
}

/** 市场卡片拿到的插件条目（共享 record + 本模块扩展位）。 */
export type PluginItem = MarketItemRecord & PluginExtra

/** QQ 机器人 bundle 名含 qqbot（@tencent-connect/dsh-qqbot）：扫码绑定入口。 */
export const isQqBotBundle = (name: string): boolean => name.toLowerCase().includes('qqbot')

/** 是否是「安装插件」入口卡。 */
export const isInstallEntry = (id: string): boolean => id === PLUGIN_INSTALL_ENTRY_ID

/**
 * 让壳市场页重新拉一遍当前 tab 的列表。
 *
 * 列表是壳拉壳渲染的，模块改完数据（卸载 / 安装 / 启停）没法直接 setState。这是模块与壳
 * 之间唯一的、非插件专属的通用钩子（任何模块都能发），壳侧只监听这一个事件名。
 */
export const MARKET_REFRESH_EVENT = 'dasep:market-refresh'

/** 发一次列表刷新请求（id 缺省 = 刷新当前 tab）。 */
export function requestMarketRefresh(id?: string): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent<string | undefined>(MARKET_REFRESH_EVENT, { detail: id }))
}

/** 拉插件列表（异常向上抛，由调用方决定空态/提示）。 */
export async function listPlugins(): Promise<PluginItem[]> {
  return await createDshRpc().call<PluginItem[]>(PLUGIN_METHODS.listMarket, { args: {} })
}

/** 启用 / 停用；返回失败原因码（无错返回 undefined）。 */
export async function setPluginEnabled(name: string, enabled: boolean): Promise<{ error?: { code: string; diagnostic?: string }; application?: string }> {
  return await createDshRpc().call<{ error?: { code: string; diagnostic?: string }; application?: string }>(
    PLUGIN_METHODS.setEnabled, { args: { name, enabled } },
  )
}

/** 卸载：**走本模块后端**（它自己 exec pnpm remove + 复刻建库配置）。 */
export async function removePlugin(name: string): Promise<{ ok: boolean; code?: string; output?: string; aligned?: boolean }> {
  return await createDshRpc().call<{ ok: boolean; code?: string; output?: string; aligned?: boolean }>(
    PLUGIN_METHODS.remove, { args: { name } },
  )
}
