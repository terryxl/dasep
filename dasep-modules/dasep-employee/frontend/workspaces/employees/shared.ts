/**
 * 员工工作台拆分后的共享小工具：时间格式化 / 员工→团队映射 / 模型目录下拉选项。
 *
 * 都是纯函数或轻量 hook，供 Sidebar / ChatPanel / EmployeeWizard / EmpSettingDialog
 * 等拆分组件复用；不放 dasep-component（仅本工作区使用）。
 */
import { useEffect, useState } from 'react'
import type { TeamDetail } from '@dasep-ai/common'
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

export interface ModelOption {
  key: string
  label: string
}

/** 单聊工具条「修改员工运行设置」弹窗的目标（模型 / 权限 / 工作空间三选一）。 */
export interface EmpSettingTarget {
  employeeId: string
  name: string
  field: 'model' | 'sandbox' | 'memory'
}

/**
 * S18b 模型下拉选项：直读 DSH 模型目录（session/modelCatalog；失败降级为空 → 仅显示默认）。
 * `<provider>:<modelId>` → 显示名。只在弹窗/向导挂载时拉一次（懒加载弹窗 = 用到才请求）。
 */
export function useModelOptions(rpc: EmployeeRpc): ModelOption[] {
  const [options, setOptions] = useState<ModelOption[]>([])
  useEffect(() => {
    let alive = true
    rpc.modelCatalog()
      .then((c) => {
        if (!alive) return
        const out: ModelOption[] = []
        for (const g of c.groups) {
          for (const m of g.models) {
            out.push({ key: `${g.id}:${m.id}`, label: `${m.name}（${g.name}）` })
          }
        }
        setOptions(out)
      })
      .catch(() => { /* 模型目录不可用：下拉只保留「默认」项 */ })
    return () => { alive = false }
  }, [rpc])
  return options
}
