import { useState } from "react";
import { ICONS } from "dasep-component"
import shell from "dasep-component/src/styles/layout.module.scss"

const TABS = [
  { label: "首页", icon: "house" },
  { label: "会话", icon: "chat" },
  { label: "技能", icon: "sparkles" },
  { label: "资料库", icon: "book" },
  { label: "我的", icon: "user" },
];

/** 底栏（移动端 ≤719px 显示）；「首页 / 资料库」跳转对应页面 */
export default function MobileTabbar({
  onOpenHome,
  onOpenLibrary,
}: {
  onOpenHome: () => void;
  onOpenLibrary: () => void;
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
            if (t.label === "资料库") onOpenLibrary();
          }}
        >
          {ICONS[t.icon]}
          <span>{t.label}</span>
        </div>
      ))}
    </nav>
  );
}