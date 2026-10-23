import { useState } from "react";
import { ICONS } from "@dasep-ai/component"
import shell from "@dasep-ai/component/src/styles/layout.module.scss"

const TABS = [
  { label: "首页", icon: "house" },
  { label: "会话", icon: "chat" },
  { label: "技能", icon: "sparkles" },
  { label: "我的", icon: "user" },
];

/** 底栏（移动端 ≤719px 显示）；「首页」跳转对应页面（资料库等模块入口走抽屉内的模块菜单） */
export default function MobileTabbar({
  onOpenHome,
}: {
  onOpenHome: () => void;
}) {
  const [active, setActive] = useState(TABS[0].label);
  return (
    <nav className={shell.tabbar}>
      {TABS.map((t) => (
        <div
          key={t.label}
          className={active === t.label ? `${shell.tab} ${shell.active}` : shell.tab}
          onClick={() => {
            setActive(t.label);
            if (t.label === "首页") onOpenHome();
          }}
        >
          {ICONS[t.icon]}
          <span>{t.label}</span>
        </div>
      ))}
    </nav>
  );
}