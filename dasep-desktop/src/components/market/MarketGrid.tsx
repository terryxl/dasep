import { type MarketItem, type MarketSourceFilter, type MarketState, type MarketTab } from "./market.data";
import type { MarketCardProps } from "./market.data";
import styles from "../../styles/market.module.scss";
import PromptCard from "./PromptCard";
import SkillCard from "./SkillCard";
import ConnectorCard from "./ConnectorCard";

/** 卡片网格：按一级 tab / 来源 / 关键词过滤 items 后，分发到三个卡片组件。 */
export default function MarketGrid({
  items,
  tab,
  source,
  keyword,
  states,
  onInstall,
  onDetail,
  onUse,
}: {
  items: MarketItem[];
  tab: MarketTab;
  source: MarketSourceFilter;
  keyword: string;
  states: Record<string, MarketState>;
  onInstall: (id: string) => void;
  onDetail: (item: MarketItem) => void;
  onUse: (item: MarketItem) => void;
}) {
  const kw = keyword.trim().toLowerCase();
  const visible = items.filter((item) => {
    const okTab = item.kind === tab;
    const st = states[item.id] ?? item.state;
    const okSrc =
      source === "all"
        ? true
        : source === "installed"
          ? st !== "not"
          : source === "pending"
            ? item.pending === true
            : item.source === source;
    const okKw = kw === "" || item.name.toLowerCase().includes(kw);
    return okTab && okSrc && okKw;
  });

  if (visible.length === 0) {
    return <div className={styles.empty}>没有匹配的内容，换个关键词试试</div>;
  }

  return (
    <div className={styles.grid}>
      {visible.map((item) => {
        const props: MarketCardProps = {
          item,
          state: states[item.id] ?? item.state,
          onInstall,
          onDetail,
          onUse,
        };
        if (item.kind === "prompt") return <PromptCard key={item.id} {...props} />;
        if (item.kind === "skill") return <SkillCard key={item.id} {...props} />;
        return <ConnectorCard key={item.id} {...props} />;
      })}
    </div>
  );
}
