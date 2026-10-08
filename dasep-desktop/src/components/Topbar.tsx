import { useState } from "react";
import { pendingApprovals, topNav } from "../../data/home";
import { ICONS, IconMenu } from "./icons";
import shell from "../styles/layout.module.scss";

/** 顶部导航（居中分段胶囊）：首页 / 工作空间 / … / 我的授权；点击「首页」跳转首页 */
function TopbarNav({ onOpenHome }: { onOpenHome: () => void }) {
  const [active, setActive] = useState(topNav[0].id);
  return (
    <div className={shell.tbCenter}>
      <nav className={shell.tbTabs}>
        {topNav.map((item) => (
          <div
            key={item.id}
            className={active === item.id ? `${shell.tbTab} ${shell.on}` : shell.tbTab}
            onClick={() => {
              setActive(item.id);
              if (item.id === "home") onOpenHome();
            }}
          >
            {ICONS[item.icon]}
            <span>{item.label}</span>
          </div>
        ))}
      </nav>
    </div>
  );
}

/** 顶部右侧：本地执行·云端管控 / 云端管控·已连接 / 待审批3 / 设置 */
function TopbarStatus({ onOpenSettings }: { onOpenSettings: () => void }) {
  return (
    <div className={shell.tbRight}>
      <span className={shell.envTag}>本地执行 · 云端管控</span>
      <div className={`${shell.stPill} ${shell.cyan} ${shell.hideSm}`} title="云端管控">
        <span className={shell.ic}>{ICONS["wifi"]}</span>
        <span className={shell.sub}>云端管控</span>
        <span className={shell.lbl}>已连接</span>
      </div>
      <div className={`${shell.stPill} ${shell.red}`} title="待审批">
        <span className={shell.ic}>{ICONS["bell"]}</span>
        <b>{pendingApprovals}</b>
      </div>
      <button className={shell.iconBtn} aria-label="设置" onClick={onOpenSettings}>
        {ICONS["gear"]}
      </button>
    </div>
  );
}

/** 顶栏：菜单按钮 + 品牌 + 主导航 + 右侧状态 */
export default function Topbar({
  onMenu,
  onOpenSettings,
  onOpenHome,
}: {
  onMenu: () => void;
  onOpenSettings: () => void;
  onOpenHome: () => void;
}) {
  return (
    <header className={shell.topbar}>
      <button className={shell.menuBtn} aria-label="菜单" onClick={onMenu}>
        <IconMenu />
      </button>
      <TopbarNav onOpenHome={onOpenHome} />
      <TopbarStatus onOpenSettings={onOpenSettings} />
    </header>
  );
}