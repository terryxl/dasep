import { useEffect, useMemo, useState } from "react";
import { shell, ConfirmDialog, toast } from "@dasep-ai/component"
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
  type MarketDetailProps,
  type MarketItem,
  type MarketSourceFilter,
  type MarketState,
  type MarketTab,
} from "../../components/market/market.data";
import { requestPromptUse } from "../../store/promptUse.ts";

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
  /** 当前打开的详情条目。 */
  const [detail, setDetail] = useState<MarketItem | null>(null);
  /** 当前打开的创建 / 上传表单。 */
  const [creating, setCreating] = useState<CreateKind | null>(null);
  /** 通过「新加」创建 / 上传的新条目（置顶展示）。 */
  const [created, setCreated] = useState<MarketItem[]>([]);
  /** 详情 ⋯ 菜单「编辑」：提示词（预填表单，update 覆盖）/ 技能（重新上传覆盖）。 */
  const [editingPrompt, setEditingPrompt] = useState<PromptRecord | null>(null);
  const [editingSkill, setEditingSkill] = useState<SkillRecord | null>(null);
  /** 详情 ⋯ 菜单「卸载」确认（真删除：技能删磁盘+DB / 提示词删 DB）。 */
  const [confirmRemove, setConfirmRemove] = useState<{ kind: "skill" | "prompt"; name: string; label: string } | null>(null);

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

  /**
   * 卡片「使用」：把提示词 / 技能交接到聊天输入框（与输入 `/` 选中效果一致）。
   * 跳哪个会话跟「引用提问」一致：当前有打开的会话就复用、没有就新开（由 App 的 onOpenChat 决定）。
   */
  const handleUse = (item: MarketItem) => {
    // 提示词带正文登记（发送时展开成 <prompt> 块）；技能只落 /name 令牌，由 DSH 分发。
    requestPromptUse(item.name, item.kind === "prompt" ? item.content : undefined);
    onOpenChat(currentSessionId ?? undefined);
  };

  /**
   * 创建提示词：调宿主写 dasep_prompt 表，成功即统一由 refreshPrompts 拉回（DB 即唯一真相源）。
   * 注意：这里【不能】再手动 addItem —— created 是给「未落库的创建技能」用的乐观假条目；
   * 提示词已落库并刷新，若再 addItem 会与 dbPrompts 的真条目一并渲染，造成列表里出现两条一样的内容。
   */
  const submitPrompt = async (v: CreatedPrompt): Promise<void> => {
    await client.createPrompt({
      name: v.name,
      description: v.desc || v.name,
      content: v.body,
      ...(v.update === true ? { update: true } : {}),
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
    // installSkill 写库后统一由 refreshSkills 拉回（DB 唯一真相源），
    // 不再手动 addItem —— 否则会同时出现「假条目」+「db 真条目」两份，与提示词创建重复缺陷同源。
    v.filePath !== undefined
      ? await client.installSkill(v.filePath, v.name, v.update)
      : await client.installSkillBytes(v.bytesB64 as string, v.name, v.update);
    await refreshSkills();
  };

  /** 详情 ⋯ 菜单「编辑」= 覆盖更新（提示词表单预填 / 技能重新上传）；提交成功刷新 + 关闭详情。 */
  const savePromptEdit = async (v: CreatedPrompt): Promise<void> => {
    await submitPrompt(v);
    setEditingPrompt(null);
    setDetail(null);
  };
  const saveSkillEdit = async (v: CreatedUpload): Promise<void> => {
    await submitUpload(v);
    setEditingSkill(null);
    setDetail(null);
  };

  /** 详情 ⋯ 菜单「卸载」确认后的执行：技能删磁盘+DB / 提示词删 DB；成功刷新 + 关详情。 */
  const doRemove = async (): Promise<void> => {
    if (confirmRemove === null) return;
    try {
      if (confirmRemove.kind === "skill") {
        await client.removeSkill(confirmRemove.name);
        await refreshSkills();
      } else {
        await client.removePrompt(confirmRemove.name);
        await refreshPrompts();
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
      void refreshSkills();
      void refreshPrompts();
    }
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

  const detailProps = (): MarketDetailProps => {
    const id = detail?.id ?? "";
    // 从 DB 实时取启用状态与来源（switch / ⋯ 菜单的依据；连接器没有这套交互）
    const skillRec = id.startsWith("db-") ? dbSkills.find((s) => `db-${s.name}` === id) : undefined;
    const promptRec = id.startsWith("db-") ? dbPrompts.find((p) => `db-${p.name}` === id) : undefined;
    return {
      state: detail !== null ? states[detail.id] ?? detail.state : "not",
      onInstall: install,
      ...(detail?.kind === "skill" && skillRec !== undefined
        ? {
            enabled: skillRec.enabled,
            onToggleEnabled: async (enabled: boolean) => {
              await client.setSkillEnabled(skillRec.name, enabled);
              await refreshSkills();
            },
            // 系统内置技能不提供「卸载」（host 侧也拒绝 bundled-not-removable）
            onEdit: () => setEditingSkill(skillRec),
            onRemove: skillRec.source === "bundled" ? undefined : () => setConfirmRemove({ kind: "skill", name: skillRec.name, label: skillRec.name }),
          }
        : {}),
      ...(detail?.kind === "prompt" && promptRec !== undefined
        ? {
            enabled: promptRec.enabled,
            onToggleEnabled: async (enabled: boolean) => {
              await client.setPromptEnabled(promptRec.name, enabled);
              await refreshPrompts();
            },
            onEdit: () => setEditingPrompt(promptRec),
            onRemove: () => setConfirmRemove({ kind: "prompt", name: promptRec.name, label: promptRec.name }),
          }
        : {}),
    };
  };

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
        onUse={handleUse}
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

      {/* 详情 ⋯ 菜单「编辑」：提示词预填表单（update 覆盖）/ 技能重新上传（update 覆盖） */}
      {editingPrompt !== null && (
        <PromptCreate
          initial={editingPrompt}
          onSubmit={savePromptEdit}
          onClose={() => setEditingPrompt(null)}
        />
      )}
      {editingSkill !== null && (
        <SkillUpload
          update
          nameHint={editingSkill.name}
          onSubmit={saveSkillEdit}
          onClose={() => setEditingSkill(null)}
        />
      )}

      {/* 详情 ⋯ 菜单「卸载」确认：卸载 = 删除（技能删磁盘+DB / 提示词删 DB，不可恢复） */}
      {confirmRemove !== null && (
        <ConfirmDialog
          title={`卸载${confirmRemove.kind === "skill" ? "技能" : "提示词"}`}
          description={`确定卸载「${confirmRemove.label}」？卸载 = 删除，${confirmRemove.kind === "skill" ? "会同时移除技能文件与记录，该技能将从聊天 / 目录消失" : "该提示词将从聊天 / 目录消失"}，且不可恢复。`}
          confirmText="卸载"
          danger
          onConfirm={() => void doRemove()}
          onCancel={() => setConfirmRemove(null)}
        />
      )}
    </div>
  );
}