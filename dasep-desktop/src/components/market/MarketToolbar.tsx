import { useRef, useState } from "react";
import { ICONS } from "@dasep-ai/component"
import { MARKET_TABS, type CreateKind, type MarketTab } from "./market.data";
import MarketAddMenu from "./MarketAddMenu";
import styles from "../../styles/market.module.scss";

/** 一级 tab 定义（壳内置 3 个 + 模块插件注册扩展，S27：数字员工市场）。 */
export interface MarketTabDef {
  id: MarketTab;
  label: string;
  color: string;
}

/** 控制行：一级 tab（字前带颜色小点，无数量）+ 搜索 + 新加。
 *  tabs 可传插件扩展（默认壳内置 3 tab）；「新加」菜单仅内置类型（模块市场采纳走卡片按钮）。 */
export default function MarketToolbar({
  tab,
  onTab,
  keyword,
  onKeyword,
  onCreate,
  tabs,
  placeholder,
}: {
  tab: MarketTab;
  onTab: (tab: MarketTab) => void;
  keyword: string;
  onKeyword: (keyword: string) => void;
  /** 选中「新加」菜单里的动作：打开对应创建 / 上传表单。 */
  onCreate: (kind: CreateKind) => void;
  /** 插件扩展 tab（缺省壳内置 3 个）。 */
  tabs?: MarketTabDef[];
  /** 搜索框占位文案（缺省按内置三类写；模块 tab 由调用方按注册 label 拼）。 */
  placeholder?: string;
}) {
  const addRef = useRef<HTMLButtonElement>(null);
  const [addOpen, setAddOpen] = useState(false);
  const tabList = tabs ?? MARKET_TABS;

  const toggleAdd = () => setAddOpen((v) => !v);

  return (
    <div className={styles.ctl}>
      <div className={styles.tabs}>
        {tabList.map((t) => (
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
          placeholder={placeholder ?? "搜索提示词 / 技能 / 连接器"}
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