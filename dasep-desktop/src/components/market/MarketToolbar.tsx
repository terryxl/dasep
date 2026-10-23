import { useRef, useState } from "react";
import { ICONS } from "@dasep-ai/component"
import { MARKET_TABS, type CreateKind, type MarketTab } from "./market.data";
import MarketAddMenu from "./MarketAddMenu";
import styles from "../../styles/market.module.scss";

/** 控制行：一级 tab（字前带颜色小点，无数量）+ 搜索 + 新加。 */
export default function MarketToolbar({
  tab,
  onTab,
  keyword,
  onKeyword,
  onCreate,
}: {
  tab: MarketTab;
  onTab: (tab: MarketTab) => void;
  keyword: string;
  onKeyword: (keyword: string) => void;
  /** 选中「新加」菜单里的动作：打开对应创建 / 上传表单。 */
  onCreate: (kind: CreateKind) => void;
}) {
  const addRef = useRef<HTMLButtonElement>(null);
  const [addOpen, setAddOpen] = useState(false);

  const toggleAdd = () => setAddOpen((v) => !v);

  return (
    <div className={styles.ctl}>
      <div className={styles.tabs}>
        {MARKET_TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            className={tab === t.id ? `${styles.tab} ${styles.tabOn}` : styles.tab}
            onClick={() => onTab(t.id)}
          >
            <span className={styles.dot} style={{ background: t.color }} />
            {t.label}
          </button>
        ))}
      </div>
      <div className={styles.search}>
        {ICONS["search"]}
        <input
          value={keyword}
          onChange={(e) => onKeyword(e.target.value)}
          placeholder="搜索提示词 / 技能 / 连接器"
        />
      </div>
      <button
        ref={addRef}
        type="button"
        className={`${styles.gbtn} ${styles.gbtnPrimary}`}
        onClick={toggleAdd}
      >
        ＋ 新加
      </button>
      {addOpen && (
        <MarketAddMenu
          anchor={addRef.current}
          onSelect={(kind) => {
            setAddOpen(false);
            onCreate(kind);
          }}
          onClose={() => setAddOpen(false)}
        />
      )}
    </div>
  );
}