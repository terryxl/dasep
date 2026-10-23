/**
 * 装配失败页（React）：createApp 返回 failures 时由壳渲染；纯展示，不裸白屏。
 */
import type { ReactElement } from 'react'
import type { AssemblyFailure } from '@dasep-ai/common'

export function AssemblyError({ failures }: { failures: AssemblyFailure[] }): ReactElement {
  return (
    <div role="alert" style={{ padding: 24, fontFamily: 'ui-monospace, monospace', color: '#b00020' }}>
      <h2>插件装配失败</h2>
      <ul>
        {failures.map((f) => (
          <li key={f.bundleId}>
            <b>{f.bundleId}</b>: {f.reason}
          </li>
        ))}
      </ul>
    </div>
  )
}
