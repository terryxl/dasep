/**
 * 员工工作台拆分后的共享小工具：时间格式化 / 员工→团队映射 / 运行设置目标。
 *
 * 都是纯函数或轻量 hook，供 Sidebar / ChatPanel / EmployeeWizard / EmpSettingDialog
 * 等拆分组件复用；不放 dasep-component（仅本工作区使用）。
 *
 * 模型下拉的**投影规则**在 `@dasep-ai/common/digital-employee` 的
 * `buildConfiguredLlmOptions()`（纯逻辑，契约层）；本文件只负责取数 + React 状态。
 */
import { useEffect, useState } from 'react'
import { buildConfiguredLlmOptions } from '@domain/index'
import { type ConfiguredLlmOption, type ModelCatalogGroupsWire, type SettingsDescribeWire, type TeamDetail } from '@domain/index'
import { createDshRpc } from '@dasep-ai/common'
import type { useEmployeeRpc } from './services/employee.rpc'

/** 员工 RPC 调用器类型（拆分组件统一用它标注 props，避免各自重复推导）。 */
export type EmployeeRpc = ReturnType<typeof useEmployeeRpc>

/** 聊天窗口时间：今天 → HH:mm；更早 → MM-DD。 */
export function fmtTime(ts: number): string {
  const d = new Date(ts)
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return d.toDateString() === now.toDateString()
    ? `${pad(d.getHours())}:${pad(d.getMinutes())}`
    : `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** 员工 → 团队名列表映射（展示徽章 / 向导「所属团队」用；一名员工可在多个团队）。 */
export function buildEmployeeTeamMap(teams: TeamDetail[]): Map<string, string[]> {
  const map = new Map<string, string[]>()
  for (const team of teams) {
    for (const member of team.members) {
      if (member.memberType === 'employee' && member.employeeId) {
        const list = map.get(member.employeeId) ?? []
        list.push(team.name)
        map.set(member.employeeId, list)
      }
    }
  }
  return map
}

/** 单聊工具条「修改员工运行设置」弹窗的目标（模型 / 权限 / 工作空间三选一）。 */
export interface EmpSettingTarget {
  employeeId: string
  name: string
  field: 'model' | 'sandbox' | 'memory'
}

/**
 * S18b 模型下拉选项：**只列用户在「设置 → 模型与智能」里真实配置过的 LLM**。
 *
 * 真源是 `settings/describe` 的 `llm-pi-ai.providers`；`session/modelCatalog`
 * 只作补全（给没显式列模型的 route 补清单 / 显示名），**不新增** route ——
 * 否则 DSH 内置适配器自带的那两条默认 DeepSeek（`deepseek-official`）会混进下拉，
 * 而用户既没创建过、也删不掉。
 *
 * 只在向导 / 弹窗挂载时拉一次（懒加载 = 用到才请求）。
 */
export function useModelOptions(): ConfiguredLlmOption[] {
  const [options, setOptions] = useState<ConfiguredLlmOption[]>([])
  useEffect(() => {
    let alive = true
    const rpc = createDshRpc()
    void (async () => {
      let describe: SettingsDescribeWire
      try {
        describe = await rpc.call<SettingsDescribeWire>('settings/describe', { args: {} })
      } catch {
        // 读不到设置文档 = 无从判断用户配了什么，保持空（不回退到内置目录，那是噪音源）
        return
      }
      let catalog: ModelCatalogGroupsWire | null = null
      try {
        catalog = await rpc.call<ModelCatalogGroupsWire>('session/modelCatalog', { args: {} })
      } catch {
        catalog = null
      }
      if (!alive) return
      setOptions(buildConfiguredLlmOptions(describe, catalog))
    })()
    return () => {
      alive = false
    }
  }, [])
  return options
}
