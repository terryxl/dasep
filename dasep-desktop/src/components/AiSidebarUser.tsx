import { user } from "../../data/home";
import { ICONS } from "./icons";
import shell from "../styles/layout.module.scss";

/** 左侧最下方：张伟头像 + 部门身份 + 设置入口 */
export default function AiSidebarUser({ onOpenSettings }: { onOpenSettings: () => void }) {
  return (
    <div className={shell.userRow}>
      <div className={shell.avatar}>{user.avatar}</div>
      <div>
        <div className={shell.userName}>{user.name}</div>
        <div className={shell.userRole}>{user.role}</div>
      </div>
      <div className={shell.gear} aria-label="设置" onClick={onOpenSettings}>
        {ICONS["gear"]}
      </div>
    </div>
  );
}