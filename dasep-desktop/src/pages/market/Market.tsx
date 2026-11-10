import {  lazy, Suspense, useEffect, useMemo, useState } from "react";
import { shell, ConfirmDialog, toast, createRpcClient, requestPromptUse } from "@dasep-ai/component";
import {
  type PromptRecord,
  type SkillRecord,
  type ConnectorProfile,
  type ConnectorInstance,
  type MarketItemRecord,
  createDshRpc,
  registry,
} from "@dasep-ai/common";
import { invalidateSlashCatalog } from "@dasep-ai/component/src/chat-view/hooks/useSlashCommands.ts";
import styles from "../../styles/market.module.scss";
import MarketToolbar from "../../components/market/MarketToolbar";
import MarketFilters from "../../components/market/MarketFilters";
import MarketGrid from "../../components/market/MarketGrid";
import ModuleMarketGrid from "../../components/market/ModuleMarketGrid";
import MarketNote from "../../components/market/MarketNote";
import PromptDetail from "../../components/market/PromptDetail";
import SkillDetail from "../../components/market/SkillDetail";
import ConnectorDetail from "../../components/market/ConnectorDetail";
import PromptCreate from "../../components/market/PromptCreate";
import SkillUpload from "../../components/market/SkillUpload";
import ConnectorCreate from "../../components/market/ConnectorCreate";
// S28 插件 tab：懒加载 —— 点击「插件」tab 才加载渲染（与市场页整体 lazy 一致）
const PluginInstallDialog = lazy(() => import("../../components/market/plugins/PluginInstallDialog"));
/** 插件市场的**降级**面板（宿主桥 dasep-plugins，S28 旧实现）：只在模块侧 plugin/listMarket
 *  拉不动时兜底渲染，保证插件管理不会因为模块没装配 / pluginManager 晚到而整块消失。 */
const PluginMarketPanel = lazy(() => import("../../components/market/plugins/PluginMarketPanel"));
import {
  connMarketState,
  profileToMarketItem,
  promptToMarketItem,
  skillToMarketItem,
  MARKET_TABS,
  type CreateKind,
  type CreatedConn,
  type CreatedPrompt,
  type CreatedUpload,
  type MarketDetailProps,
  type MarketItem,
  type MarketSourceFilter,
  type MarketState,
  type MarketTab,
} from "../../components/market/market.data";

export const name = "left-market";

/**
 * 市场列表的**模块级缓存**：切走再切回（组件重挂载）60s 内不重拉。
 *
 * 为什么做在模块级：App 是条件渲染，进一次市场页 = 重挂载 = mount effect 全量拉
 * skills/prompts/connectors/assetAuth 四路（dev 下 StrictMode 还会翻倍）。
 * 这些列表只在用户自己创建/安装/卸载/授权裁决时才变，而**每条变更路径都会调
 * refresh*(true) 强制绕过缓存**，所以 TTL 只需兜「防长期陈旧」。
 * 失败不缓存（宿主/云桥晚到时下次切回自动重试）。
 */
const MARKET_CACHE_TTL_MS = 60_000;
const marketListCache: Record<string, { at: number; data: unknown }> = {};
const marketListInflight: Record<string, Promise<unknown>> = {};
async function cachedMarketList<T>(key: string, fetcher: () => Promise<T>, force: boolean): Promise<T> {
  const hit = marketListCache[key];
  if (!force && hit !== undefined && Date.now() - hit.at < MARKET_CACHE_TTL_MS) return hit.data as T;
  if (!force && marketListInflight[key] !== undefined) return marketListInflight[key] as Promise<T>;
  const request = fetcher()
    .then((data) => {
      marketListCache[key] = { at: Date.now(), data };
      return data;
    })
    .finally(() => {
      if (marketListInflight[key] === request) delete marketListInflight[key];
    });
  marketListInflight[key] = request;
  return request;
}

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
export default function Market({
  onOpenChat,
  currentSessionId,
}: {
  onOpenChat: (id?: string) => void;
  currentSessionId: string | null;
}) {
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
  /**
   * S27/S28：**模块注册的市场 tab**（数字员工 / 插件 …）。壳只按注册渲染，不写死模块 UI。
   *
   * ⚠️ 2026-11-01 修「市场后面多了一个插件 tab」：壳内置的 `plugins` tab（自带 PluginMarketPanel）
   * 与模块注册的 `plugin` tab 同时存在，于是 tab 条上出现两个「插件」——而模块那个因为壳没有
   * 通用渲染分支，点开还会掉到连接器列表里。现在**模块 tab 统一走通用渲染**（ModuleMarketGrid
   * + 模块自带的 card 组件），壳内置的 plugins tab 已从 MARKET_TABS 移除，只留一个。
   */
  const marketContributions = useMemo(() => registry.markets(), []);
  /** 当前 tab 对应的模块贡献（undefined = 壳内置的提示词 / 技能 / 连接器 tab）。 */
  const activeContrib = useMemo(
    () => marketContributions.find((m) => m.id === tab),
    [marketContributions, tab],
  );
  const employeeContrib = marketContributions.find((m) => m.id === "employee");
  const EmployeeDetailComp = employeeContrib?.components?.detail;
  /** 模块市场列表缓存：key = 贡献 id；**进入对应 tab 才拉**（不在进页面时把所有模块市场都请求一遍）。 */
  const [moduleRecords, setModuleRecords] = useState<Record<string, MarketItemRecord[]>>({});
  /** 模块市场拉取失败信息（key = 贡献 id）；插件 tab 失败时降级到宿主桥面板。 */
  const [moduleError, setModuleError] = useState<Record<string, string>>({});
  /** 当前打开的详情条目。 */
  const [detail, setDetail] = useState<MarketItem | null>(null);
  /** S27：数字员工详情（独立弹窗，用模板原文展示人设/能力）。 */
  const [employeeDetail, setEmployeeDetail] = useState<MarketItemRecord | null>(null);
  /** 当前打开的创建 / 上传表单。 */
  const [creating, setCreating] = useState<CreateKind | null>(null);
  /** 卡片「接入」打开连接器创建表单时预选的类型（db-<profileCode> 去掉前缀）。 */
  const [creatingConnProfile, setCreatingConnProfile] = useState<string | null>(null);
  /** 详情 ⋯ 菜单「编辑」：提示词（预填表单，update 覆盖）/ 技能（重新上传覆盖）/ 连接器实例（预填表单，update）。 */
  const [editingPrompt, setEditingPrompt] = useState<PromptRecord | null>(null);
  const [editingConn, setEditingConn] = useState<ConnectorInstance | null>(null);
  /** 详情 / 卡片 ⋯ 菜单「卸载」确认（真删除：技能删磁盘+DB / 提示词删 DB / 连接器实例删 DB+patch）。 */
  const [confirmRemove, setConfirmRemove] = useState<
    { kind: "skill" | "prompt" | "conn"; name: string; serverName?: string; label: string } | null
  >(null);

  const refreshSkills = async (force = false) => {
    try {
      const list = await cachedMarketList("skills", () => client.listInstalledSkills(), force);
      setDbSkills(list);
      setStates((prev) => ({
        ...prev,
        ...Object.fromEntries(list.map((s) => [`db-${s.name}`, (s.state === "installed" ? "installed" : "not") as MarketState])),
      }));
      // 安装/卸载/停用/启用/覆盖更新任一落库后，聊天 `/` 目录立即按新 DB 状态出（清掉模块级缓存）
      invalidateSlashCatalog();
    } catch {
      // 宿主未就绪 / 桥未挂载：技能 tab 空列表（不阻断页面其余功能）。
      setDbSkills([]);
    }
  };

  const refreshPrompts = async (force = false) => {
    try {
      const list = await cachedMarketList("prompts", () => client.listPrompts(), force);
      setDbPrompts(list);
      setStates((prev) => ({
        ...prev,
        ...Object.fromEntries(list.map((p) => [`db-${p.name}`, (p.state === "pending" ? "not" : "installed") as MarketState])),
      }));
      // 创建/卸载/停用/启用/覆盖更新任一落库后，聊天 `/` 目录立即按新 DB 状态出（清掉模块级缓存）
      invalidateSlashCatalog();
    } catch {
      // 宿主未就绪 / 桥未挂载：提示词 tab 空列表（不阻断页面其余功能）。
      setDbPrompts([]);
    }
  };

  const refreshConnectors = async (force = false) => {
    try {
      const [profiles, instances] = await cachedMarketList(
        "connectors",
        () => Promise.all([client.listConnectorProfiles(), client.listConnectorInstances()]),
        force,
      );
      setDbProfiles(profiles);
      setDbInstances(instances);
      // states 覆盖表用与 profileToMarketItem 相同的细粒度连接态（此前残留两态 installed/not，
      // 会把「连接失败 / 连接中 / 已停用」盖回「已连接」，让真实态映射失效）。
      setStates((prev) => ({
        ...prev,
        ...Object.fromEntries(profiles.map((p) => [`db-${p.code}`, connMarketState(instances, p.code)])),
      }));
    } catch {
      // 宿主未就绪 / 桥未挂载：连接器 tab 空列表（不阻断页面其余功能）。
      setDbProfiles([]);
      setDbInstances([]);
    }
  };

  /**
   * 模块市场：调该贡献注册的 listEndpoint 拉列表。
   * **失败不缓存**（管理员服务是晚到的，模块侧 `pluginManager` 未就绪时会抛），
   * 下次切回该 tab 会重试；失败信息留在 moduleError 里给渲染层做降级。
   */
  const loadModuleMarket = async (contrib: { id: string; listEndpoint: string }) => {
    try {
      const list = await createDshRpc().call<MarketItemRecord[]>(contrib.listEndpoint, { args: {} });
      setModuleRecords((prev) => ({ ...prev, [contrib.id]: list }));
      setModuleError((prev) => {
        if (prev[contrib.id] === undefined) return prev;
        const next = { ...prev };
        delete next[contrib.id];
        return next;
      });
      setStates((prev) => ({
        ...prev,
        ...Object.fromEntries(list.map((r) => [r.id, r.adopted ? ("installed" as MarketState) : ("not" as MarketState)])),
      }));
    } catch (err) {
      const e = err as { message?: string };
      setModuleError((prev) => ({ ...prev, [contrib.id]: e.message ?? "加载失败" }));
    }
  };

  /** 切到某个模块 tab 才拉它的列表（拉过就复用缓存；失败的每次切回都重试）。 */
  useEffect(() => {
    if (activeContrib === undefined) return;
    if (moduleRecords[activeContrib.id] !== undefined) return;
    void loadModuleMarket(activeContrib);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeContrib]);

  /** 模块 / 安装弹窗发来的「刷新市场列表」请求：事件名与模块 plugin.rpc.ts 的 MARKET_REFRESH_EVENT
   *  对齐（'dasep:market-refresh'，detail = 贡献 id，缺省 = 当前 tab）。模块改完数据没法直接
   *  setState，只能发全局事件；壳在此统一响应并**绕过缓存**重拉。 */
  useEffect(() => {
    const onMarketRefresh = (e: Event) => {
      const id = (e as CustomEvent<string | undefined>).detail;
      const contrib = id === undefined ? activeContrib : marketContributions.find((m) => m.id === id);
      if (contrib !== undefined) void loadModuleMarket(contrib);
    };
    window.addEventListener("dasep:market-refresh", onMarketRefresh);
    return () => window.removeEventListener("dasep:market-refresh", onMarketRefresh);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [marketContributions, activeContrib]);

  /** S27 采纳：调模块 adoptEndpoint → 复制模板建员工；成功刷新列表（已采纳态）。 */
  const handleAdopt = async (id: string) => {
    const contrib = employeeContrib;
    if (contrib === undefined) { toast("数字员工市场未就绪"); return; }
    try {
      const res = await createDshRpc().call<{ ok: boolean; message?: string; name?: string }>(contrib.adoptEndpoint, { args: { id } });
      if (res.ok !== true) throw new Error(res.message ?? "采纳失败");
      toast(`已创建数字员工「${res.name ?? id}」`);
      setEmployeeDetail(null);
      await loadModuleMarket(contrib);
    } catch (err) {
      const e = err as { message?: string };
      toast(e.message ?? "采纳失败");
    }
  };

  // 首次进入页面加载技能 / 提示词 / 连接器 DB 列表（带 60s 模块级缓存：切菜单回来不重拉；
  // 创建/安装/卸载/授权裁决等变更路径都传 force=true 绕过，见 cachedMarketList）
  useEffect(() => {
    void refreshSkills(false);
    void refreshPrompts(false);
    void refreshConnectors(false);
    void refreshAuth(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * 资产授权态（已连云态）：key=`${kind}:${name}`。
   * 未连云 / 桥未就绪时后端返回空 —— 此时不打标、不拦（单机自由使用）。
   * pending=审核中（不可用、/ 不出）；granted=可用；rejected=不可用。
   */
  const [authMap, setAuthMap] = useState<Record<string, { state: "granted" | "pending" | "rejected"; assetId: string }>>({});
  const refreshAuth = async (force = false) => {
    try {
      const result = await cachedMarketList("assetAuth", () => client.listAssetAuth(), force);
      if (!result.active) { setAuthMap({}); return; }
      const m: typeof authMap = {};
      for (const a of result.entries) m[`${a.kind}:${a.name}`] = { state: a.state, assetId: a.assetId };
      setAuthMap(m);
    } catch {
      // 桥未挂载（未连云）：空 map = 不打标
    }
  };
  /** 该市场条目的授权态（仅 skill/conn 有；prompt 本期不接）。 */
  const authOf = (item: MarketItem): { state: "granted" | "pending" | "rejected"; assetId: string } | undefined => {
    const kind = item.kind === "conn" ? "connector" : item.kind;
    if (kind !== "skill" && kind !== "connector") return undefined;
    return authMap[`${kind}:${item.name}`];
  };

  const install = (id: string) => {
    setStates((prev) => ({ ...prev, [id]: "installed" }));
  };

  /**
   * 卡片「使用」：提示词 / 技能交接到聊天输入框（与输入 `/` 选中效果一致）；
   * 连接器卡片 = 打开详情（连接器无聊天 `/name` 引用概念，reply 图标映射为查看）。
   * 跳哪个会话跟「引用提问」一致：当前有打开的会话就复用、没有就新开（由 App 的 onOpenChat 决定）。
   */
  const handleUse = (item: MarketItem) => {
    // 企业态：审核中 / 被拒的 skill/connector 不允许「使用」（闸门侧也会拦模型调用）。
    const auth = authOf(item);
    if (auth?.state === "pending") {
      toast("该内容审核中，通过后即可使用");
      return;
    }
    if (auth?.state === "rejected") {
      toast("该内容未获授权");
      return;
    }
    if (item.kind === "conn") {
      setDetail(item);
      return;
    }
    // 提示词带正文登记（发送时展开成 <prompt> 块）；技能只落 /name 令牌，由 DSH 分发。
    requestPromptUse(item.name, item.kind === "prompt" ? item.content : undefined);
    onOpenChat(currentSessionId ?? undefined);
  };

  /** 该类型下最近创建的实例（卡片 ⋯ 菜单的停用/启用、编辑、卸载操作对象；多实例以最新为准）。 */
  const latestInstOf = (item: MarketItem): ConnectorInstance | undefined => {
    const profileCode = item.id.replace(/^db-/, "");
    const list = dbInstances.filter((i) => i.profileCode === profileCode);
    if (list.length === 0) return undefined;
    return [...list].sort((a, b) => b.createdAt - a.createdAt)[0];
  };

  /** 编辑连接器实例：调宿主 dasep-connectors/update（写库 + 同步 patch）。 */
  const updateConn = async (v: {
    serverName: string;
    name: string;
    transport: "stdio" | "streamable-http";
    config: ConnectorInstance["config"];
  }): Promise<void> => {
    await client.updateConnectorInstance(v);
    await refreshConnectors(true);
  };
  /** 卡片 ⋯ 菜单「编辑」提交成功：关表单 + 关详情。 */
  const saveConnEdit = async (v: Parameters<typeof updateConn>[0]): Promise<void> => {
    await updateConn(v);
    setEditingConn(null);
    setDetail(null);
  };

  /**
   * 连接器卡片「接入」：打开创建实例表单并预选该类型（区别于 install 的本地乐观翻转）。
   * 提交走 submitConn 落库 dasep_connector_instance，刷新后该类型出现实例 → 卡片变「已连接」，
   * 跳到其他页再回来也不会还原。
   */
  const handleConnect = (item: MarketItem) => {
    setCreatingConnProfile(item.id.replace(/^db-/, ""));
    setCreating("conn");
  };

  /**
   * 创建提示词：调宿主写 dasep_prompt 表，成功即统一由 refreshPrompts 拉回（DB 即唯一真相源，
   * 不再做任何前端假条目置顶）。
   */
  const submitPrompt = async (v: CreatedPrompt): Promise<void> => {
    await client.createPrompt({
      name: v.name,
      description: v.desc || v.name,
      content: v.body,
      ...(v.update === true ? { update: true } : {}),
    });
    await refreshPrompts(true);
  };

  const submitUpload = async (v: CreatedUpload): Promise<void> => {
    if (v.filePath === undefined && v.bytesB64 === undefined) {
      throw new Error("缺少安装包数据：请通过“点击选择”选取本地文件（或拖入 ≤16MB 的安装包）。");
    }
    // installSkill 写库后统一由 refreshSkills 拉回（DB 唯一真相源），不做前端假条目。
    v.filePath !== undefined
      ? await client.installSkill(v.filePath, v.name, v.update)
      : await client.installSkillBytes(v.bytesB64 as string, v.name, v.update);
    await refreshSkills(true);
    await refreshAuth(true);
  };

  /** 详情 ⋯ 菜单「编辑」= 覆盖更新（提示词表单预填 / 技能重新上传）；提交成功刷新 + 关闭详情。 */
  const savePromptEdit = async (v: CreatedPrompt): Promise<void> => {
    await submitPrompt(v);
    setEditingPrompt(null);
    setDetail(null);
  };

  /** 详情 ⋯ 菜单「卸载」确认后的执行：技能删磁盘+DB / 提示词删 DB / 连接器实例删 DB+patch；成功刷新 + 关详情。 */
  const doRemove = async (): Promise<void> => {
    if (confirmRemove === null) return;
    try {
      if (confirmRemove.kind === "skill") {
        await client.removeSkill(confirmRemove.name);
        await refreshSkills(true);
      } else if (confirmRemove.kind === "prompt") {
        await client.removePrompt(confirmRemove.name);
        await refreshPrompts(true);
      } else if (confirmRemove.serverName !== undefined) {
        await client.removeConnectorInstance(confirmRemove.serverName);
        await refreshConnectors(true);
      }
      setConfirmRemove(null);
      setDetail(null);
    } catch (err) {
      setConfirmRemove(null);
      // 卸载失败：toast 暴露具体原因（bundled 拒绝 / 目录越界等），详情保持打开
      const e = err as { code?: string; message?: string };
      if (typeof e.message === "string") {
        toast(e.message);
      }
      void refreshSkills(true);
      void refreshPrompts(true);
    }
  };

  /**
   * 创建连接器实例：宿主默认落库为 state=created（未真正接入）；
   * 随后用 dasep-connectors/test 真探测可达性，成功才置 enabled（写 patch → DSH 握手连接），
   * 失败置 failed 并 toast 原因——卡片据此显示「已连接 / 连接失败」，不再无脑「已连接」。
   */
  const submitConn = async (v: CreatedConn): Promise<void> => {
    // 乐观置「连接中…」（避免刷新前闪现未接入）
    setStates((prev) => ({ ...prev, [`db-${v.profileCode}`]: "connecting" }));
    await client.createConnectorInstance({
      serverName: v.serverName,
      profileCode: v.profileCode,
      name: v.name,
      transport: v.transport,
      config: v.config as ConnectorInstance["config"],
      ...(v.credentialRef !== undefined && v.credentialRef !== "" ? { credentialRef: v.credentialRef } : {}),
    });
    let ok = false;
    let msg = "";
    try {
      const r = await client.testConnectorInstance({
        transport: v.transport,
        config: v.config as ConnectorInstance["config"],
      });
      ok = r.ok;
      msg = r.message;
    } catch (e) {
      ok = false;
      msg = e instanceof Error ? e.message : String(e);
    }
    try {
      await client.setConnectorInstanceState(v.serverName, ok ? "enabled" : "failed");
    } catch {
      // 状态回写失败不阻断（下次刷新仍按 DB 实际态）
    }
    if (!ok) toast(`连接器连接失败：${msg}`);
    await refreshConnectors(true);
    await refreshAuth(true);
  };

  /** 仅保存连接器实例：落库（state=created，不探测、不自动连接）；供创建态「保存」按钮，区别于 submitConn 的「接入」。 */
  const saveConn = async (v: CreatedConn): Promise<void> => {
    await client.createConnectorInstance({
      serverName: v.serverName,
      profileCode: v.profileCode,
      name: v.name,
      transport: v.transport,
      config: v.config as ConnectorInstance["config"],
      ...(v.credentialRef !== undefined && v.credentialRef !== "" ? { credentialRef: v.credentialRef } : {}),
    });
    await refreshConnectors(true);
    await refreshAuth(true);
  };

  /** 切换实例状态（启用/停用）→ 同步 DSH patch（HMR 生效）；失败抛错由详情弹窗展示。 */
  const setConnState = async (serverName: string, state: string): Promise<void> => {
    await client.setConnectorInstanceState(serverName, state);
    await refreshConnectors(true);
  };

  /** 删除实例 → 摘除 patch 条目；成功刷新 DB 列表。 */
  const removeConn = async (serverName: string): Promise<void> => {
    await client.removeConnectorInstance(serverName);
    await refreshConnectors(true);
  };

  /** 按市场条目 id（db-<name>）查 DB 记录：卡片 ⋯ 菜单 / 详情右上角 switch 的同一数据源。 */
  const recOf = (
    id: string,
  ): { kind: "skill"; rec: SkillRecord } | { kind: "prompt"; rec: PromptRecord } | null => {
    if (!id.startsWith("db-")) return null;
    const s = dbSkills.find((x) => `db-${x.name}` === id);
    if (s !== undefined) return { kind: "skill", rec: s };
    const p = dbPrompts.find((x) => `db-${x.name}` === id);
    if (p !== undefined) return { kind: "prompt", rec: p };
    return null;
  };

  const detailProps = (): MarketDetailProps => {
    const found = detail !== null ? recOf(detail.id) : null;
    if (found === null) {
      // 连接器：⋯ 菜单的停用/启用、编辑、卸载作用于该类型下最近创建的实例（多实例以最新为准）
      const inst = detail?.kind === "conn" ? latestInstOf(detail) : undefined;
      return {
        state: detail !== null ? states[detail.id] ?? detail.state : "not",
        onInstall: install,
        enabled: inst?.state === "enabled",
        onToggleEnabled:
          inst !== undefined
            ? async (enabled: boolean) => {
                await client.setConnectorInstanceState(inst.serverName, enabled ? "enabled" : "disabled");
                await refreshConnectors(true);
              }
            : undefined,
        onEdit:
          inst !== undefined
            ? () => setEditingConn(inst)
            : undefined,
        onRemove:
          inst !== undefined
            ? () => setConfirmRemove({ kind: "conn", name: inst.serverName, serverName: inst.serverName, label: inst.name })
            : undefined,
      };
    }
    if (found.kind === "skill") {
      return {
        state: detail !== null ? states[detail.id] ?? detail.state : "not",
        onInstall: install,
        enabled: found.rec.enabled,
        onToggleEnabled: async (enabled: boolean) => {
          await client.setSkillEnabled(found.rec.name, enabled);
          await refreshSkills(true);
        },
        // 技能不支持「编辑」（更新通过重新上传覆盖）；系统内置技能也不提供「卸载」（host 侧也拒绝）
        onRemove: found.rec.source === "bundled" ? undefined : () => setConfirmRemove({ kind: "skill", name: found.rec.name, label: found.rec.name }),
      };
    }
    return {
      state: detail !== null ? states[detail.id] ?? detail.state : "not",
      onInstall: install,
      enabled: found.rec.enabled,
      onToggleEnabled: async (enabled: boolean) => {
        await client.setPromptEnabled(found.rec.name, enabled);
        await refreshPrompts(true);
      },
      onEdit: () => setEditingPrompt(found.rec),
      onRemove: () => setConfirmRemove({ kind: "prompt", name: found.rec.name, label: found.rec.name }),
    };
  };

  // 技能 / 提示词 / 连接器 tab 均用 DB 数据（DB 唯一真相源；创建/上传成功统一刷新）
  const skillItems = useMemo(() => dbSkills.map(skillToMarketItem), [dbSkills]);
  const promptItems = useMemo(() => dbPrompts.map(promptToMarketItem), [dbPrompts]);
  const connItems = useMemo(() => dbProfiles.map((p) => profileToMarketItem(p, dbInstances)), [dbProfiles, dbInstances]);
  // S27：数字员工 tab = 模块注册市场商品（模板 + 采纳态，record 直喂模块注册 card 组件）
  const items = tab === "skill"
    ? skillItems
    : tab === "prompt"
      ? promptItems
      : connItems;
  // 一级 tab：壳内置 3 个（提示词 / 技能 / 连接器）+ 模块插件注册扩展（数字员工、插件）
  const tabDefs = useMemo(
    () => [
      ...MARKET_TABS,
      ...marketContributions.map((m) => ({ id: m.id as MarketTab, label: m.label, color: m.color })),
    ],
    [marketContributions],
  );
  /** 模块 tab 的 card 组件（模块注册；缺 card = 该 tab 没有可渲染内容）。 */
  const ModuleCardComp = activeContrib?.components?.card;
  /** 插件 tab 不出「来源」筛选与页脚说明：插件卡片没有 官方/团队/社区 这层语义。 */
  const hideMarketChrome = activeContrib?.id === "plugin";

  return (
    <div className={`${shell.page} ${styles.market}`}>
      <MarketToolbar
        tab={tab}
        onTab={setTab}
        keyword={keyword}
        onKeyword={setKeyword}
        onCreate={setCreating}
        tabs={tabDefs}
        placeholder={`搜索${activeContrib?.label ?? "提示词 / 技能 / 连接器"}`}
      />
      {!hideMarketChrome && <MarketFilters source={source} onSource={setSource} />}
      {activeContrib !== undefined &&
      activeContrib.id === "plugin" &&
      moduleError[activeContrib.id] !== undefined ? (
        /* 降级：模块侧插件市场拉不动（模块没装配 / DSH pluginManager 还没就绪）时，
           退回宿主桥那套面板 —— 插件管理不能整块消失。 */
        <Suspense fallback={null}>
          <PluginMarketPanel keyword={keyword} />
        </Suspense>
      ) : activeContrib !== undefined && ModuleCardComp !== undefined ? (
        moduleRecords[activeContrib.id] === undefined ? null : (
          <ModuleMarketGrid
            records={moduleRecords[activeContrib.id] ?? []}
            source={source}
            keyword={keyword}
            Card={ModuleCardComp}
            onAdopt={(id) => void handleAdopt(id)}
            onDetail={(item) => {
              // 数字员工有模块注册的详情弹窗；插件卡片的详情由卡片自己弹（注册时就没给 detail 组件）。
              if (activeContrib.id !== "employee") return;
              setDetail(null);
              setEmployeeDetail(item);
            }}
          />
        )
      ) : (
        <MarketGrid
          items={items}
          tab={tab}
          source={source}
          keyword={keyword}
          states={states}
          onInstall={(id) => {
            if (tab === "employee") {
              void handleAdopt(id);
              return;
            }
            install(id);
          }}
          onDetail={(item) => {
            setEmployeeDetail(null);
            setDetail(item);
          }}
          onUse={handleUse}
          onConnect={handleConnect}
          enabledOf={(item) => {
            const found = recOf(item.id);
            if (found !== null) return found.rec.enabled;
            // 连接器卡片：启用状态 = 该类型下最近实例的 state（有实例才显示 ⋯ 菜单的停用/启用）
            if (item.kind === "conn") return latestInstOf(item)?.state === "enabled";
            return undefined;
          }}
          onToggleEnabled={async (item, enabled) => {
            const found = recOf(item.id);
            if (found === null) {
              const inst = item.kind === "conn" ? latestInstOf(item) : undefined;
              if (inst === undefined) return;
              await client.setConnectorInstanceState(inst.serverName, enabled ? "enabled" : "disabled");
              await refreshConnectors(true);
              return;
            }
            if (found.kind === "skill") {
              await client.setSkillEnabled(found.rec.name, enabled);
              await refreshSkills(true);
            } else {
              await client.setPromptEnabled(found.rec.name, enabled);
              await refreshPrompts(true);
            }
          }}
          onEdit={(item) => {
            const found = recOf(item.id);
            if (found === null) {
              if (item.kind === "conn") {
                // 已接入 → 编辑实例（预填表单走 /update）。未接入时卡片不再传 onEdit（⋯ 菜单只剩
                // 「接入」，创建语义不再冒充编辑）；此分支仅作兜底，正常不会触达。
                const inst = latestInstOf(item);
                if (inst !== undefined) setEditingConn(inst);
                else handleConnect(item);
              }
              return;
            }
            if (found.kind === "prompt") setEditingPrompt(found.rec);
          }}
          onRemove={(item) => {
            const found = recOf(item.id);
            if (found === null) {
              const inst = item.kind === "conn" ? latestInstOf(item) : undefined;
              if (inst !== undefined) setConfirmRemove({ kind: "conn", name: inst.serverName, serverName: inst.serverName, label: inst.name });
              return;
            }
            if (found.kind === "skill" && found.rec.source !== "bundled") {
              setConfirmRemove({ kind: "skill", name: found.rec.name, label: found.rec.name });
            } else if (found.kind === "prompt") {
              setConfirmRemove({ kind: "prompt", name: found.rec.name, label: found.rec.name });
            }
          }}
          onAddItem={(item) => {
            if (item.kind === "conn") handleConnect(item);
          }}
          authStateOf={(item) => authOf(item)?.state}
        />
      )}
      {!hideMarketChrome && <MarketNote />}

      {/* 已连云态：打开的 skill/connector 若审核中，给一行 mock 通过/拒审（替代真实审批收口）。 */}
      {detail !== null && authOf(detail)?.state === "pending" && (
        <div style={{ padding: "8px 12px", margin: "8px 0", borderRadius: 8, background: "rgba(255,193,7,0.12)", color: "#c77700", display: "flex", gap: 12, alignItems: "center" }}>
          <span>审核中（mock 裁决）：{detail.name}</span>
          <button
            onClick={async () => {
              const auth = authOf(detail);
              if (!auth) return;
              await client.resolveAssetAuth(auth.assetId, "approve");
              toast("已通过授权");
              await refreshAuth(true);
            }}
          >
            通过
          </button>
          <button
            onClick={async () => {
              const auth = authOf(detail);
              if (!auth) return;
              await client.resolveAssetAuth(auth.assetId, "reject");
              toast("已拒绝");
              await refreshAuth(true);
            }}
          >
            拒审
          </button>
        </div>
      )}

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
            // 连接器详情底部「接入」= 打开创建表单（带该类型预选；可多实例，区别于 prompt/skill 的一次性安装）
            onInstall={() => {
              setCreatingConnProfile(detail.id.replace(/^db-/, ""));
              setCreating("conn");
            }}
            profile={dbProfiles.find((p) => `db-${p.code}` === detail.id) ?? null}
            instances={dbInstances.filter((i) => `db-${i.profileCode}` === detail.id)}
            onSetState={setConnState}
            onRemove={removeConn}
          />
        ))}

      {/* S27：数字员工市场详情（模块注册 detail 组件；角色/人设/能力白名单 + 采纳走 adoptEndpoint） */}
      {employeeDetail !== null && EmployeeDetailComp !== undefined && (
        <EmployeeDetailComp
          record={employeeDetail}
          adopted={employeeDetail.adopted}
          onAdopt={(id) => void handleAdopt(id)}
          onClose={() => setEmployeeDetail(null)}
        />
      )}

      {creating === "prompt" && (
        <PromptCreate onSubmit={submitPrompt} onClose={() => setCreating(null)} />
      )}
      {creating === "upload" && (
        <SkillUpload onSubmit={submitUpload} onClose={() => setCreating(null)} />
      )}
      {creating === "conn" && (
        <ConnectorCreate
          profiles={dbProfiles}
          initialProfileCode={creatingConnProfile ?? undefined}
          onSubmit={submitConn}
          onSave={saveConn}
          onTest={(input) =>
            client.testConnectorInstance({
              transport: input.transport,
              config: input.config as ConnectorInstance["config"],
            })
          }
          onClose={() => {
            setCreatingConnProfile(null);
            setCreating(null);
          }}
        />
      )}

      {/* S28 插件安装弹窗（「＋ 新加 → 安装插件」；懒加载，安装/加载/启用走 DSH 闭环） */}
      {creating === "plugin" && (
        <Suspense fallback={null}>
          <PluginInstallDialog onClose={() => setCreating(null)} />
        </Suspense>
      )}

      {/* 详情 ⋯ 菜单「编辑」：提示词预填表单（update 覆盖）/ 技能重新上传（update 覆盖） */}
      {editingPrompt !== null && (
        <PromptCreate
          initial={editingPrompt}
          onSubmit={savePromptEdit}
          onClose={() => setEditingPrompt(null)}
        />
      )}
      {editingConn !== null && (
        <ConnectorCreate
          profiles={dbProfiles}
          editValue={editingConn}
          onUpdate={saveConnEdit}
          onTest={(input) =>
            client.testConnectorInstance({
              transport: input.transport,
              config: input.config as ConnectorInstance["config"],
            })
          }
          onClose={() => setEditingConn(null)}
        />
      )}

      {/* 详情 / 卡片 ⋯ 菜单「卸载」确认：卸载 = 删除（技能删磁盘+DB / 提示词删 DB / 连接器实例删 DB+patch，不可恢复） */}
      {confirmRemove !== null && (
        <ConfirmDialog
          title={`卸载${confirmRemove.kind === "skill" ? "技能" : confirmRemove.kind === "prompt" ? "提示词" : "连接器"}`}
          description={`确定卸载「${confirmRemove.label}」？卸载 = 删除，${
            confirmRemove.kind === "skill"
              ? "会同时移除技能文件与记录，该技能将从聊天 / 目录消失"
              : confirmRemove.kind === "prompt"
                ? "该提示词将从聊天 / 目录消失"
                : "该连接器实例将从 DSH 移除（含同步配置），聊天中对应 mcp 工具随之消失"
          }，且不可恢复。`}
          confirmText="卸载"
          danger
          onConfirm={() => void doRemove()}
          onCancel={() => setConfirmRemove(null)}
        />
      )}
    </div>
  );
}