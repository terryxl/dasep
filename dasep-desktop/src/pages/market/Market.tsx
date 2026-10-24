import { useState } from "react";
import shell from "@dasep-ai/component/src/styles/layout.module.scss"
import styles from "../../styles/market.module.scss";
import MarketToolbar from "../../components/market/MarketToolbar";
import MarketFilters from "../../components/market/MarketFilters";
import MarketGrid from "../../components/market/MarketGrid";
import MarketNote from "../../components/market/MarketNote";
import PromptDetail from "../../components/market/PromptDetail";
import SkillDetail from "../../components/market/SkillDetail";
import ConnectorDetail from "../../components/market/ConnectorDetail";
import PromptCreate from "../../components/market/PromptCreate";
import SkillCreate from "../../components/market/SkillCreate";
import SkillUpload from "../../components/market/SkillUpload";
import ConnectorCreate from "../../components/market/ConnectorCreate";
import {
  MARKET_ITEMS,
  type CreateKind,
  type CreatedConn,
  type CreatedPrompt,
  type CreatedSkill,
  type CreatedUpload,
  type MarketItem,
  type MarketSourceFilter,
  type MarketState,
  type MarketTab,
  type MarketCardProps,
} from "../../components/market/market.data";

export const name = "left-market";
/**
 * 应用市场页面（右侧工作区，非弹窗）。
 *
 * 提示词 / 技能 / 连接器三类内容，搜索、来源筛选、安装与新增；
 * 点击卡片弹出对应类型的详情弹窗，「＋ 新加」展开左下菜单后打开创建 / 上传表单，
 * 提交成功即把新条目加入列表。通过左侧菜单「提示词 · 技能 · 业务连接」进入。
 */
export default function Market() {
  const [tab, setTab] = useState<MarketTab>("prompt");
  const [source, setSource] = useState<MarketSourceFilter>("all");
  const [keyword, setKeyword] = useState("");
  /** 各条目的运行期安装状态（初始取自数据）。 */
  const [states, setStates] = useState<Record<string, MarketState>>(() =>
    Object.fromEntries(MARKET_ITEMS.map((i) => [i.id, i.state])),
  );
  /** 当前打开的详情条目。 */
  const [detail, setDetail] = useState<MarketItem | null>(null);
  /** 当前打开的创建 / 上传表单。 */
  const [creating, setCreating] = useState<CreateKind | null>(null);
  /** 通过「新加」创建 / 上传的新条目（置顶展示）。 */
  const [created, setCreated] = useState<MarketItem[]>([]);

  const install = (id: string) => {
    setStates((prev) => ({ ...prev, [id]: "installed" }));
  };

  const addItem = (item: MarketItem) => {
    setCreated((prev) => [item, ...prev]);
    setCreating(null);
  };

  const submitPrompt = (v: CreatedPrompt) => {
    addItem({
      id: `u-p-${Date.now()}`,
      kind: "prompt",
      source: v.scope === "社区" ? "社区" : "团队",
      state: "not",
      name: v.name,
      meta: `${v.scope === "社区" ? "社区" : "团队"} · v0.1.0`,
      desc: v.desc || v.name,
      rate: "5.0",
      installs: "0",
      icon: "sparkle",
    });
  };

  const submitSkill = (v: CreatedSkill) => {
    addItem({
      id: `u-s-${Date.now()}`,
      kind: "skill",
      source: "团队",
      state: "not",
      name: v.name,
      meta: "团队 · v0.1.0",
      desc: v.desc || v.name,
      rate: "5.0",
      installs: "0",
      icon: "doclines",
    });
  };

  const submitUpload = (v: CreatedUpload) => {
    addItem({
      id: `u-s-${Date.now()}`,
      kind: "skill",
      source: "团队",
      state: "not",
      name: v.name,
      meta: `团队 · ${v.file}`,
      desc: `已导入本地上传的安装包 ${v.file}`,
      rate: "5.0",
      installs: "0",
      icon: "docdown",
      pending: true,
    });
  };

  const submitConn = (v: CreatedConn) => {
    addItem({
      id: `u-c-${Date.now()}`,
      kind: "conn",
      source: "团队",
      state: "not",
      name: v.name,
      meta: `团队 · ${v.type}`,
      desc: `${v.type} · ${v.endpoint}${v.auth !== "无" ? ` · ${v.auth} 鉴权` : ""}`,
      rate: "5.0",
      installs: "0",
      icon: "globe",
    });
  };

  const detailProps = (): Omit<MarketCardProps, "item" | "onDetail"> => ({
    state: detail !== null ? states[detail.id] ?? detail.state : "not",
    onInstall: install,
  });

  const items = [...created, ...MARKET_ITEMS];

  return (
    <div className={`${shell.page} ${styles.market}`}>
      <MarketToolbar
        tab={tab}
        onTab={setTab}
        keyword={keyword}
        onKeyword={setKeyword}
        onCreate={setCreating}
      />
      <MarketFilters source={source} onSource={setSource} />
      <MarketGrid
        items={items}
        tab={tab}
        source={source}
        keyword={keyword}
        states={states}
        onInstall={install}
        onDetail={setDetail}
      />
      <MarketNote />

      {detail !== null &&
        (detail.kind === "prompt" ? (
          <PromptDetail item={detail} {...detailProps()} onClose={() => setDetail(null)} />
        ) : detail.kind === "skill" ? (
          <SkillDetail item={detail} {...detailProps()} onClose={() => setDetail(null)} />
        ) : (
          <ConnectorDetail item={detail} {...detailProps()} onClose={() => setDetail(null)} />
        ))}

      {creating === "prompt" && (
        <PromptCreate onSubmit={submitPrompt} onClose={() => setCreating(null)} />
      )}
      {creating === "skill" && (
        <SkillCreate onSubmit={submitSkill} onClose={() => setCreating(null)} />
      )}
      {creating === "upload" && (
        <SkillUpload onSubmit={submitUpload} onClose={() => setCreating(null)} />
      )}
      {creating === "conn" && (
        <ConnectorCreate onSubmit={submitConn} onClose={() => setCreating(null)} />
      )}
    </div>
  );
}