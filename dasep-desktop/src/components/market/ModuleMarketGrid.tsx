import type { ComponentType } from "react";
import type { MarketCardContributionProps, MarketItemRecord } from "@dasep-ai/common";
import styles from "../../styles/market.module.scss";

/** 模块注册市场 tab 的通用卡片网格（S27）：壳不写死模块市场 UI，
 *  网格样式沿用市场页，卡片由模块注册的 card 组件渲染（record 直喂）。
 *  过滤：来源（官方/团队/社区/已安装/待审核）+ 关键词（名称/描述）。 */
export default function ModuleMarketGrid({
  records,
  source,
  keyword,
  Card,
  onAdopt,
  onDetail,
}: {
  records: MarketItemRecord[];
  source: string;
  keyword: string;
  Card: ComponentType<MarketCardContributionProps>;
  onAdopt: (id: string) => void;
  onDetail: (item: MarketItemRecord) => void;
}) {
  const kw = keyword.trim().toLowerCase();
  const visible = records.filter((r) => {
    const src = r.source === "cloud" ? "社区" : "官方";
    const okSrc =
      source === "all"
        ? true
        : source === "installed"
          ? r.adopted
          : source === "pending"
            ? false
            : src === source;
    const okKw =
      kw === "" ||
      r.name.toLowerCase().includes(kw) ||
      (r.description ?? r.role ?? "").toLowerCase().includes(kw);
    return okSrc && okKw;
  });

  if (visible.length === 0) {
    return <div className={styles.empty}>没有匹配的内容，换个关键词试试</div>;
  }

  return (
    <div className={styles.grid}>
      {visible.map((r) => (
        <Card
          key={r.id}
          item={r}
          state={r.adopted ? "installed" : "not"}
          onAdopt={onAdopt}
          onDetail={onDetail}
        />
      ))}
    </div>
  );
}
