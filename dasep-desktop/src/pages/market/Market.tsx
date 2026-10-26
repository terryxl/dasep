import { useEffect, useMemo, useState } from "react";
import { shell } from "@dasep-ai/component"
import type { PromptRecord, SkillRecord, ConnectorProfile, ConnectorInstance } from "@dasep-ai/common";
import { createRpcClient } from "../../services/client.ts";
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
  profileToMarketItem,
  promptToMarketItem,
  skillToMarketItem,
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
 *
 * 技能（skill）tab 的数据源 = dasep_skill 表（host/dasep-skill-installer 的 listInstalledSkills），
 * 不再使用静态 mock；上传安装走 installSkill RPC（落盘用户技能根 + 写 DB）。
 */
export default function Market() {
  const client = createRpcClient();
  const [tab, setTab] = useState<MarketTab>("prompt");
  const [source, setSource] = useState<MarketSourceFilter>("all");
  const [keyword, setKeyword] = useState("");
  /** 各条目的运行期安装状态（初始空；各 tab 数据到达后由 DB 映射填充）。 */
  const [states, setStates] = useState<Record<string, MarketState>>({});
  /** 技能 tab 的 DB 数据（dasep_skill 全量，含内置 bundled seed）。 */
  const [dbSkills, setDbSkills] = useState<SkillRecord[]>([]);
  /** 提示词 tab 的 DB 数据（dasep_prompt 全量）。 */
  const [dbPrompts, setDbPrompts] = useState<PromptRecord[]>([]);
  /** 连接器 tab 的 DB 数据：类型目录（dasep_connector_profile 全量，含预置 bundled）。 */
  const [dbProfiles, setDbProfiles] = useState<ConnectorProfile[]>([]);
  /** 连接器 tab 的 DB 数据：用户实例（dasep_connector_instance 全量）。 */
  const [dbInstances, setDbInstances] = useState<ConnectorInstance[]>([]);
  /** 当前打开的详情条目。 */
  const [detail, setDetail] = useState<MarketItem | null>(null);
  /** 当前打开的创建 / 上传表单。 */
  const [creating, setCreating] = useState<CreateKind | null>(null);
  /** 通过「新加」创建 / 上传的新条目（置顶展示）。 */
  const [created, setCreated] = useState<MarketItem[]>([]);

  const refreshSkills = async () => {
    try {
      const list = await client.listInstalledSkills();
      setDbSkills(list);
      setStates((prev) => ({
        ...prev,
        ...Object.fromEntries(list.map((s) => [`db-${s.name}`, (s.state === "installed" ? "installed" : "not") as MarketState])),
      }));
    } catch {
      // 宿主未就绪 / 桥未挂载：技能 tab 空列表（不阻断页面其余功能）。
      setDbSkills([]);
    }
  };

  const refreshPrompts = async () => {
    try {
      const list = await client.listPrompts();
      setDbPrompts(list);
      setStates((prev) => ({
        ...prev,
        ...Object.fromEntries(list.map((p) => [`db-${p.name}`, (p.state === "pending" ? "not" : "installed") as MarketState])),
      }));
    } catch {
      // 宿主未就绪 / 桥未挂载：提示词 tab 空列表（不阻断页面其余功能）。
      setDbPrompts([]);
    }
  };

  const refreshConnectors = async () => {
    try {
      const [profiles, instances] = await Promise.all([client.listConnectorProfiles(), client.listConnectorInstances()]);
      setDbProfiles(profiles);
      setDbInstances(instances);
      setStates((prev) => ({
        ...prev,
        ...Object.fromEntries(profiles.map((p) => {
          const mine = instances.filter((i) => i.profileCode === p.code);
          return [`db-${p.code}`, (mine.length > 0 ? "installed" : "not") as MarketState];
        })),
      }));
    } catch {
      // 宿主未就绪 / 桥未挂载：连接器 tab 空列表（不阻断页面其余功能）。
      setDbProfiles([]);
      setDbInstances([]);
    }
  };

  // 首次进入页面加载技能 / 提示词 / 连接器 DB 列表（后续创建成功后主动刷新）
  useEffect(() => {
    void refreshSkills();
    void refreshPrompts();
    void refreshConnectors();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const install = (id: string) => {
    setStates((prev) => ({ ...prev, [id]: "installed" }));
  };

  const addItem = (item: MarketItem) => {
    setCreated((prev) => [item, ...prev]);
    setCreating(null);
  };

  /** 创建提示词：调宿主写 dasep_prompt 表（DB 即真相源）；成功置顶展示 + 刷新 DB 列表。 */
  const submitPrompt = async (v: CreatedPrompt): Promise<void> => {
    const rec = await client.createPrompt({
      name: v.name,
      description: v.desc || v.name,
      content: v.body,
    });
    addItem({
      id: `u-p-${Date.now()}`,
      kind: "prompt",
      source: v.scope === "社区" ? "社区" : "团队",
      state: "installed",
      name: rec.name,
      meta: `${v.scope === "社区" ? "社区" : "团队"} · v${rec.version}`,
      desc: rec.description,
      rate: "5.0",
      installs: "0",
      icon: "sparkle",
      content: rec.content,
    });
    await refreshPrompts();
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

  /** 上传安装：调宿主安装器（安全解压 → frontmatter 校验 → 落盘 → 写 DB）；失败抛错由表单展示。 */
  const submitUpload = async (v: CreatedUpload): Promise<void> => {
    if (v.filePath === undefined && v.bytesB64 === undefined) {
      throw new Error("缺少安装包数据：请通过“点击选择”选取本地文件（或拖入 ≤16MB 的安装包）。");
    }
    const result = v.filePath !== undefined
      ? await client.installSkill(v.filePath, v.name)
      : await client.installSkillBytes(v.bytesB64 as string, v.name);
    addItem({
      id: `u-s-${Date.now()}`,
      kind: "skill",
      source: "团队",
      state: "installed",
      name: result.skill.name,
      meta: `团队 · v${result.skill.version}`,
      desc: result.skill.description,
      rate: "5.0",
      installs: "0",
      icon: "docdown",
    });
    await refreshSkills();
  };

  /** 创建连接器实例：调宿主写 dasep_connector_instance（enabled 时同步 cordis.patch.yml）；
   *  成功刷新 DB 列表（不置顶假条目，连接器以 DB 为唯一真相源）。 */
  const submitConn = async (v: CreatedConn): Promise<void> => {
    await client.createConnectorInstance({
      serverName: v.serverName,
      profileCode: v.profileCode,
      name: v.name,
      transport: v.transport,
      config: v.config as ConnectorInstance["config"],
      ...(v.credentialRef !== undefined && v.credentialRef !== "" ? { credentialRef: v.credentialRef } : {}),
    });
    await refreshConnectors();
  };

  /** 切换实例状态（启用/停用）→ 同步 DSH patch（HMR 生效）；失败抛错由详情弹窗展示。 */
  const setConnState = async (serverName: string, state: string): Promise<void> => {
    await client.setConnectorInstanceState(serverName, state);
    await refreshConnectors();
  };

  /** 删除实例 → 摘除 patch 条目；成功刷新 DB 列表。 */
  const removeConn = async (serverName: string): Promise<void> => {
    await client.removeConnectorInstance(serverName);
    await refreshConnectors();
  };

  const detailProps = (): Omit<MarketCardProps, "item" | "onDetail"> => ({
    state: detail !== null ? states[detail.id] ?? detail.state : "not",
    onInstall: install,
  });

  // 技能 / 提示词 / 连接器 tab 均用 DB 数据（+ 本次创建/上传成功的 created 置顶仅技能/提示词）
  const skillItems = useMemo(() => dbSkills.map(skillToMarketItem), [dbSkills]);
  const promptItems = useMemo(() => dbPrompts.map(promptToMarketItem), [dbPrompts]);
  const connItems = useMemo(() => dbProfiles.map((p) => profileToMarketItem(p, dbInstances)), [dbProfiles, dbInstances]);
  const items = tab === "skill"
    ? [...created.filter((i) => i.kind === "skill"), ...skillItems]
    : tab === "prompt"
      ? [...created.filter((i) => i.kind === "prompt"), ...promptItems]
      : connItems;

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
          <ConnectorDetail
            item={detail}
            {...detailProps()}
            onClose={() => setDetail(null)}
            // 连接器详情底部「接入」= 打开创建表单（可多实例，区别于 prompt/skill 的一次性安装）
            onInstall={() => setCreating("conn")}
            profile={dbProfiles.find((p) => `db-${p.code}` === detail.id) ?? null}
            instances={dbInstances.filter((i) => `db-${i.profileCode}` === detail.id)}
            onSetState={setConnState}
            onRemove={removeConn}
          />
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
        <ConnectorCreate
          profiles={dbProfiles}
          onSubmit={submitConn}
          onClose={() => setCreating(null)}
        />
      )}
    </div>
  );
}