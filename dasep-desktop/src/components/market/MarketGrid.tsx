import { type MarketItem, type MarketSourceFilter, type MarketState, type MarketTab } from "./market.data";
import type { MarketCardProps } from "./market.data";
import styles from "../../styles/market.module.scss";
import PromptCard from "./PromptCard";
import SkillCard from "./SkillCard";
import ConnectorCard from "./ConnectorCard";
import EmployeeMarketCard from "./EmployeeMarketCard";

/** 卡片网格：按一级 tab / 来源 / 关键词过滤 items 后，分发到三个卡片组件。
 *  enabled / onToggleEnabled / onEdit / onRemove：已安装技能/提示词/连接器卡片的 ⋯ 菜单
 * （停用/启用、编辑、卸载）；onAddItem：连接器卡片的「接入」菜单入口。 */
export default function MarketGrid({
  items,
  tab,
  source,
  keyword,
  states,
  onInstall,
  onDetail,
  onUse,
  onConnect,
  enabledOf,
  onToggleEnabled,
  onEdit,
  onRemove,
  onAddItem,
  authStateOf,
}: {
  items: MarketItem[];
  tab: MarketTab;
  source: MarketSourceFilter;
  keyword: string;
  states: Record<string, MarketState>;
  onInstall: (id: string) => void;
  onDetail: (item: MarketItem) => void;
  onUse: (item: MarketItem) => void;
  /** 连接器卡片「接入」：打开创建实例表单并落库（区别于 onInstall 的本地乐观翻转）。 */
  onConnect?: (item: MarketItem) => void;
  /** 已安装项启用状态（按 id 查，如 db-<name>；连接器/未安装不查）。 */
  enabledOf?: (item: MarketItem) => boolean | undefined;
  onToggleEnabled?: (item: MarketItem, enabled: boolean) => void;
  onEdit?: (item: MarketItem) => void;
  onRemove?: (item: MarketItem) => void;
  /** ⋯ 菜单首项（连接器卡片「接入」）。 */
  onAddItem?: (item: MarketItem) => void;
  /** 企业态审核态（granted/pending/rejected/undefined）；undefined = 单机态不打标。 */
  authStateOf?: (item: MarketItem) => "granted" | "pending" | "rejected" | undefined;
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
    const okKw =
      kw === "" ||
      item.name.toLowerCase().includes(kw) ||
      (item.desc ?? "").toLowerCase().includes(kw) ||
      (item.meta ?? "").toLowerCase().includes(kw);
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
          enabled: enabledOf?.(item),
          onToggleEnabled: onToggleEnabled !== undefined ? (enabled) => onToggleEnabled(item, enabled) : undefined,
          // 技能不支持「编辑」（更新走重新上传覆盖），卡片 ⋯ 菜单只留 停用/启用 + 卸载
          onEdit: item.kind === "skill" ? undefined : onEdit !== undefined ? () => onEdit(item) : undefined,
          onRemove: onRemove !== undefined ? () => onRemove(item) : undefined,
          onAddItem: onAddItem !== undefined ? () => onAddItem(item) : undefined,
          authState: authStateOf?.(item),
        };
        if (item.kind === "prompt") return <PromptCard key={item.id} {...props} />;
        if (item.kind === "skill") return <SkillCard key={item.id} {...props} />;
        if (item.kind === "employee") return <EmployeeMarketCard key={item.id} {...props} />;
        return <ConnectorCard key={item.id} {...props} onConnect={onConnect} />;
      })}
    </div>
  );
}
