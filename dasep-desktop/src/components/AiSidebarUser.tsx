import { user } from "../../data/home";
import { ICONS } from "@dasep-ai/component"
import shell from "@dasep-ai/component/src/styles/layout.module.scss"

/** 左侧最下方：张三头像 + 部门身份 + 设置入口 */
export default function AiSidebarUser({ onOpenSettings }: { onOpenSettings: () => void }) {
  return (
    <div className={shell.userRow}>
      <div className={shell.avatar}>{user.avatar}</div>
      <div>
        <div className={shell.userName}>{user.name}</div>
        <div className={shell.userRole}>{user.role}</div>
      </div>
      {/* 不能写成 onClick={onOpenSettings}：DOM 事件会把 MouseEvent 当首个实参
          传给 onOpenSettings(page?)，导致 SettingsModal 的 initial 变成事件对象、
          菜单高亮全部失配（面板回落通用但菜单无选中态）。 */}
      <div className={shell.gear} aria-label="设置" onClick={() => onOpenSettings()}>
        {ICONS["gear"]}
      </div>
    </div>
  );
}