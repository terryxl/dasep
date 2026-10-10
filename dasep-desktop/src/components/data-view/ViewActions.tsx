/**
 * 数据视图 · 按钮组（工具栏 / 批量条共用）。
 *
 * 纯展示：只把 `UiActionModel[]` 画成一排按钮，点击回调原样上报动作；
 * 补齐 `intent.id` / 组装上下文由上层（`DataListView`）负责。
 */

import type { ViewActionsProps } from './types.ts'
import { actionClass } from './helpers.ts'

export default function ViewActions({ actions, disabled = false, onAction }: ViewActionsProps) {
    return (
        <>
            {actions.map((action) => (
                <button
                    key={action.id}
                    type="button"
                    className={actionClass(action)}
                    disabled={disabled || action.disabled}
                    title={action.disabledReason}
                    onClick={() => onAction(action)}
                >
                    {action.label}
                </button>
            ))}
        </>
    )
}
