import {  useEffect, useRef, useState } from "react";
import SettingsHeader from "../../components/setting/SettingsHeader";
import Segmented from "../../components/setting/Segmented";
import Toggle from "../../components/setting/Toggle";
import {
  useWorkspace,
  ICONS,
  WorkspaceFlow,
  useModelChainEnabled,
  setModelChainEnabled,
  settingsStyles as styles,
  toast,
  createRpcClient,
} from '@dasep-ai/component';
import { useTheme } from "../../hooks/useTheme";
import {
  useProcessDisplayMode,
  setProcessDisplayMode,
  PROCESS_DISPLAY_MODES,
  type ProcessDisplayMode,
} from "@dasep-ai/component/src/chat-view/store/thinkingChainStore.ts";
import {
  useChatFormDisplayMode,
  setChatFormDisplayMode,
  CHAT_FORM_DISPLAY_MODES,
  type ChatFormDisplayMode,
} from "@dasep-ai/component/src/chat-view/store/chatFormDisplayStore.ts";
import {
  useGateConfig,
  loadGateConfig,
  setGateConfig,
  GATE_LIMIT_MIN,
  GATE_LIMIT_MAX,
} from "../../store/gateConfigStore";
import type { TaskGateConfigInput } from "@dasep-ai/component/src/chat-view/services/types.ts";
import {
  useChatDocDisplay,
  setChatDocDisplay,
  CHAT_DOC_DISPLAY_MODES,
  type ChatDocDisplayMode,
} from "@dasep-ai/component/src/chat-view/store/docPreviewStore.ts";
import {
  useFollowupMode,
  setFollowupMode,
  FOLLOWUP_MODES,
  type FollowupMode,
} from "@dasep-ai/component/src/chat-view/store/followupModeStore.ts";
import { useTranslateLang, setTranslateLang, TRANSLATE_LANGS } from "../../store/translateLangStore";
import {
  useSkillAutoInvoke,
  setSkillAutoInvoke,
} from "../../store/skillAutoInvokeStore";
import {
  useApprovalPollConfig,
  initApprovalPollConfig,
  setApprovalPollConfig,
  APPROVAL_POLL_IDLE_SEC_MIN,
  APPROVAL_POLL_IDLE_SEC_MAX,
} from "@dasep-ai/component/src/chat-view/store/approvalPollStore.ts";
import {
  useLongConversationConfig,
  initLongConversationSettings,
  setLongConversationConfig,
  type CompactionSyncView,
} from "../../store/longConversationSettingsStore";
import type { LongConversationConfig } from "@dasep-ai/common";
import s from "../../styles/long-conversation-settings.module.scss";
import {
  getDefaultPermission,
  setDefaultPermission,
  PERMISSION_MODES,
  PERMISSION_LABELS,
  type SandboxMode,
} from "@dasep-ai/component/src/chat-view/hooks/useSessionPermission.ts";
import type { ThemeChoice } from "../../store/themeStore";

export const name = "setting-general";
/** 外观分段：界面文案 → 主题取值。 */
const THEME_OPTIONS: ReadonlyArray<{ label: string; value: ThemeChoice }> = [
  { label: "深色", value: "dark" },
  { label: "浅色", value: "light" },
  { label: "跟随系统", value: "system" },
];

/**
 * 数字输入行（设置 · 通用 · 长会话用）：草稿字符串态 → blur/Enter 才提交，
 * 避免「0.」被 Number 吃掉、清空变 0；提交时按 decimals 四舍五入 + 越界夹取，
 * 夹取闪红边不弹窗。与数字员工设置页的 NumRow（dasep-employee settings.tsx）同款行为，
 * 输入框样式见 long-conversation-settings.module.scss。
 */
function NumRow(props: {
  label: string
  desc: string
  value: number
  min: number
  max: number
  /** 小数位（不传 = 整数，提交时四舍五入）。 */
  decimals?: number
  /** 写盘失败标记（与 Toggle 行同款「未保存」）。 */
  failed?: boolean
  onChange: (v: number) => void
}) {
  const { value, min, max, decimals, onChange } = props;
  const [draft, setDraft] = useState<string>(() => String(value));
  const [bad, setBad] = useState(false);
  const badTimer = useRef<number | null>(null);

  // 外部值变化（挂载回填 / 回读归一）→ 同步草稿。输入过程中 value 不变，故不会打断输入。
  useEffect(() => {
    setDraft(String(value));
  }, [value]);

  useEffect(
    () => () => {
      if (badTimer.current !== null) window.clearTimeout(badTimer.current);
    },
    [],
  );

  const commit = (): void => {
    const text = draft.trim();
    const n = text === "" ? Number.NaN : Number(text);
    if (!Number.isFinite(n)) {
      // 空 / 非法：回退到已生效值，绝不把脏值写进配置
      setDraft(String(value));
      return;
    }
    const rounded =
      decimals === undefined ? Math.round(n) : Math.round(n * 10 ** decimals) / 10 ** decimals;
    const clamped = Math.min(max, Math.max(min, rounded));
    if (clamped !== value) onChange(clamped);
    setDraft(String(clamped));
    if (clamped !== rounded) {
      setBad(true);
      if (badTimer.current !== null) window.clearTimeout(badTimer.current);
      badTimer.current = window.setTimeout(() => setBad(false), 900);
    }
  };

  return (
    <div className={styles.row}>
      <div className={styles.rowMain}>
        <div className={styles.lb}>{props.label}</div>
        <div className={styles.ds}>{props.desc}</div>
      </div>
      <div className={styles.val}>
        <input
          className={bad ? `${s.num} ${s.numBad}` : s.num}
          type="text"
          inputMode={decimals === undefined ? "numeric" : "decimal"}
          value={draft}
          aria-label={props.label}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              commit();
              e.currentTarget.blur();
            } else if (e.key === "Escape") {
              setDraft(String(value));
              e.currentTarget.blur();
            }
          }}
        />
        {props.failed ? (
          <span
            className={styles.gateErr}
            title="写入失败：本次改动未生效（原因见 app.log 的 dasep-ui.longConversation 记录）"
          >
            未保存
          </span>
        ) : null}
      </div>
    </div>
  );
}

/**
 * 设置 · 通用
 * 参考 design/settings.html「通用」区块：显示（含任务并发阀门）+ 工作空间（默认数据域已去掉）。
 * 默认工作空间复用聊天窗的整套 WorkspaceFlow（历史列表 / 创建项目 / 目录浏览器，
 * 同一份 useWorkspace 单例）；按钮只做锚点 + 浮层开关。
 * 默认工作空间的持久化走桌面端自身偏好配置（`~/.dasep/dasep-desktop/config.yml`），见
 * src/store/workspaceStore.ts —— 与聊天窗创建/登记的工作空间同一份。
 *
 * 「任务并发阀门」原在任务中心面板里（`components/TaskGateQueue.tsx`），现挪到这里 ——
 * 它是**配置**不是任务视图。**存储 = config.yml 的 `taskGate` 键**，读写与「默认工作空间」
 * 同一条桥（`getDesktopConfig` / `setDesktopConfig`），见 store/gateConfigStore.ts ——
 * 与聊天发送前过闸时读的是同一份（host 侧按 mtime 热重载）。
 * 词面口径：UI 上一律叫「任务并发阀门」（限的是**任务**数，不是"会话数"）——
 * 底层仍按会话持槽位（一个会话同时只跑一个任务），所以两者数值等价。
 *
 * 「默认操作权限」（工作空间卡片第一行，2026-10-15 加）= 聊天输入框下方「授权」的**初始档位**。
 * 存储同样是 config.yml 的顶层键（`defaultPermission`），但**读写入口不在 store 目录**：
 * 它落在 `hooks/useSessionPermission.ts` —— 那个模块本来就是聊天侧读/切档位的唯一来源，
 * 设置页与聊天侧共用一份，避免同一配置出现两个来源。
 * 语义：新建窗口时取本值作初始档；聊天窗里切档不写回本值，但在**本次运行内**该手选值
 * 优先于本值（每次提问都按聊天窗显示的档下发），重开应用后才重新从本值起步。
 *
 * 「聊天历史文档展示模式」（显示卡片第 4 行，2026-10-15 加）= 模型回复里本地文档的
 * 呈现方式：预览模式为文档卡片（图片 / Markdown 可展开），文本模式为原始路径文字。
 * 存储同样是 config.yml 顶层键（`chatDocDisplay`，字符串档位 preview / text），
 * 读写入口在 store/docPreviewStore.ts；渲染侧在
 * components/chat/markdown/MarkdownText.tsx（订阅 store，不从聊天页透传 prop）
 * —— 切换后历史消息即时重渲染。
 */
export default function GeneralSettings() {
  const { choice, set: setTheme } = useTheme();
  const chainEnabled = useModelChainEnabled();
  const processMode = useProcessDisplayMode();
  const formMode = useChatFormDisplayMode();
  const { default: defaultWs, defaultPath } = useWorkspace();
  const [wsOpen, setWsOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);

  // ── 任务并发阀门（读一次 + 写回；不是轮询 —— 设置页不需要实时刷新）──
  // 配置值真源 = config.yml 的 `taskGate`（与「默认工作空间 / 工作步骤展示」同桥同文件）；
  // runtime 是顺带取的运行时信息（CPU 核数 / 在飞 / 排队），取不到照样显示配置值。
  const { values: gate, runtime: gateRuntime, error: gateError } = useGateConfig();
  const [gateBusy, setGateBusy] = useState(false);
  const [gateFailed, setGateFailed] = useState(false);

  useEffect(() => {
    void loadGateConfig();
  }, []);

  // ── 长会话（P0-1 骨架配置面；默认值沿用调研结论，当前不接线消费，见 store 头注释）──
  // 真源 = config.yml 顶层 `longConversation` 键（与数字员工的 employeeModule.longConversation
  // **同构但独立**：不同顶层键、各自持久化）。启动时已由 main.tsx 的 initLongConversationSettings()
  // 读入 store，这里只订阅；挂载时再补一次幂等 init（兜 config 桥未就绪的场景），
  // 失败保留旧值只记 error —— 抖动不让控件闪成「不可用」。
  const { values: lc, error: lcError } = useLongConversationConfig();
  const [lcBusy, setLcBusy] = useState(false);
  const [lcFailed, setLcFailed] = useState(false);
  /** #9：保存后 profile patch 的补写结论（null = 还没保存过 / 未回话）。 */
  const [lcSync, setLcSync] = useState<CompactionSyncView | null>(null);

  useEffect(() => {
    void initLongConversationSettings();
  }, []);

  const applyLongConversation = (next: LongConversationConfig): void => {
    if (lcBusy) return;
    setLcBusy(true);
    void setLongConversationConfig(next)
      .then((res) => {
        setLcFailed(!res.ok);
        setLcSync(res.sync);
      })
      .finally(() => setLcBusy(false));
  };

  // ── 聊天历史文档展示模式（两档 tab，乐观更新 + 一次写回）──
  // 真源 = config.yml 的 `chatDocDisplay`（与「工作步骤展示 / 模型调用链」同桥同文件）；
  // 启动时已由 main.tsx 的 initChatDocDisplay() 读入 store，这里直接订阅即可，不另读一次。
  // 渲染侧消费在 components/chat/markdown/MarkdownText.tsx（store 订阅，非透传 prop），
  // 所以切换后已渲染的聊天历史立刻跟着变，无需重进会话。
  const docDisplay = useChatDocDisplay();
  const [docDisplayFailed, setDocDisplayFailed] = useState(false);

  const applyDocDisplay = (next: ChatDocDisplayMode): void => {
    void setChatDocDisplay(next).then((ok) => setDocDisplayFailed(!ok));
  };

  // ── 执行中追加消息模式（两档 tab，点击即保存）──
  // 真源 = config.yml 的 `followupMode`（与「工作步骤展示 / 模型调用链」同桥同文件；
  // 配置文件里没有该键时，schema 默认值与 store 的 DEFAULT_MODE 都回落 'steer' = 打断，
  // 与主题（useTheme）同一「修改直接保存、无未保存提示」范式 —— 写盘失败由应用日志兜底，不打扰界面）。
  // 启动时已由 main.tsx 的 initFollowupMode() 读入 store，这里直接订阅即可，不另读一次。
  // 消费在 useChatSession.submit（发送唯一入口）：下发 session/prompt 的 mode 时读本 store。
  const followupMode = useFollowupMode();

  const applyFollowupMode = (next: FollowupMode): void => {
    void setFollowupMode(next);
  };

  // ── 翻译语言（下拉框，乐观更新 + 一次写回）──
  // 真源 = config.yml 的 `translateLang`（ISO 639-1 代码）；store 由 main.tsx 启动时初始化。
  // 消费在 host 进程（host/dasep-meta.ts#translateText 自己读同一份 config.yml，
  // 所以这里改完下一次翻译就生效，不必重启 DSH，也不用把值透传给聊天页）。
  const translateLang = useTranslateLang();
  const [translateFailed, setTranslateFailed] = useState(false);

  const applyTranslateLang = (next: string): void => {
    void setTranslateLang(next).then((ok) => setTranslateFailed(!ok));
  };

  // ── 技能自动调用总开关（两态 Toggle，乐观更新 + 一次写回）──
  // 真源 = config.yml 的 `skillAutoInvoke`（默认 false = 关闭 = 禁止自动调用，仅 / 引用可用）；
  // 启动时已由 main.tsx 的 initSkillAutoInvoke() 读入 store，这里直接订阅即可，不另读一次。
  // 消费在 DSH 进程侧 host/dasep-skill-auto-invoke.ts（按 mtime 热读），切开关即时生效，不必重启 DSH。
  const skillAutoInvoke = useSkillAutoInvoke();
  const [skillAutoInvokeFailed, setSkillAutoInvokeFailed] = useState(false);

  const applySkillAutoInvoke = (next: boolean): void => {
    void setSkillAutoInvoke(next).then((ok) => setSkillAutoInvokeFailed(!ok));
  };

  // ── 业务审批 · 审批状态轮询（开关 + 空闲频率合并成一项联动；2026-11-14 用户口径：
  //    默认关闭、默认 30 秒；开关打开才显示秒数输入、关闭隐藏；改动直接保存，
  //    不显示「已保存 / 未保存」——失败只落 app.log 的 dasep-ui.approvalPoll）──
  // 真源 = config.yml 顶层 `approvalPoll` 键（dasep-config 桥，同「技能自动调用」等
  // 同桥同文件）；消费在 chat 侧 PermissionAskBar#schedule（每排下一拍现读 + 订阅
  // 本 store），所以这里改完即时生效，不必重启 / 重进会话。
  const pollCfg = useApprovalPollConfig();
  // 秒数输入的草稿态：blur / Enter 才提交并夹取（与上面 NumRow 同款行为，但这里是
  // 行内小输入框、与开关同排联动显示）。越界夹取时闪红边提示，不弹窗。
  const [idleDraft, setIdleDraft] = useState<string>(() => String(pollCfg.idleSec));
  const [idleBad, setIdleBad] = useState(false);
  const idleBadTimer = useRef<number | null>(null);

  useEffect(() => {
    void initApprovalPollConfig();
  }, []);

  // 外部值变化（挂载回填 / 回读归一）→ 同步草稿；输入过程中 value 不变，不会打断输入。
  useEffect(() => {
    setIdleDraft(String(pollCfg.idleSec));
  }, [pollCfg.idleSec]);

  useEffect(
    () => () => {
      if (idleBadTimer.current !== null) window.clearTimeout(idleBadTimer.current);
    },
    [],
  );

  const applyApprovalPoll = (patch: { enabled?: boolean; idleSec?: number }): void => {
    void setApprovalPollConfig(patch);
  };

  const commitIdleSec = (): void => {
    const text = idleDraft.trim();
    const n = text === "" ? Number.NaN : Number(text);
    if (!Number.isFinite(n)) {
      // 空 / 非法：回退到已生效值，绝不把脏值写进配置
      setIdleDraft(String(pollCfg.idleSec));
      return;
    }
    const clamped = Math.min(
      APPROVAL_POLL_IDLE_SEC_MAX,
      Math.max(APPROVAL_POLL_IDLE_SEC_MIN, Math.round(n)),
    );
    if (clamped !== pollCfg.idleSec) applyApprovalPoll({ idleSec: clamped });
    setIdleDraft(String(clamped));
    if (clamped !== n) {
      setIdleBad(true);
      if (idleBadTimer.current !== null) window.clearTimeout(idleBadTimer.current);
      idleBadTimer.current = window.setTimeout(() => setIdleBad(false), 900);
    }
  };

  // ── 默认操作权限（读一次 + 写回；同「任务并发阀门」：设置页不需要轮询）──
  // 真源 = config.yml 的 `defaultPermission`，**与聊天侧（hooks/useSessionPermission）
  // 读的是同一份**：那个模块既是聊天输入框「授权」的来源，也是这里的读写入口，不另开 store。
  // null = 还没读到（读配置是异步的），读到才渲染分段控件 —— 避免先显示一个错的档位。
  const [permDefault, setPermDefault] = useState<SandboxMode | null>(null);
  const [permFailed, setPermFailed] = useState(false);

  useEffect(() => {
    void getDefaultPermission().then(setPermDefault);
  }, []);

  const applyDefaultPermission = (next: SandboxMode): void => {
    setPermDefault(next); // 乐观更新：控件立刻跟手（写失败再补「未保存」提示）
    void setDefaultPermission(next).then((ok) => setPermFailed(!ok));
  };

  const applyGate = (input: TaskGateConfigInput): void => {
    if (gateBusy) return;
    setGateBusy(true);
    void setGateConfig(input)
      .then((ok) => setGateFailed(!ok))
      .finally(() => setGateBusy(false));
  };

  /** 生效上限：`limit === null`（按 CPU 自动）时用 host 算好的默认值展示。 */
  const gateLimit =
    gate === null ? GATE_LIMIT_MIN : (gate.limit ?? gateRuntime?.defaultLimit ?? GATE_LIMIT_MIN);

  const workspaceLabel =
    defaultWs?.name ??
    (defaultPath ? (defaultPath.split(/[\\/]/).filter(Boolean).pop() ?? defaultPath) : null) ??
    "设置工作空间";

  // 浮层开着时 Esc 只收浮层、不透传到底层设置弹窗（捕获阶段截断）。
  useEffect(() => {
    if (!wsOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setWsOpen(false);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [wsOpen]);

  const currentLabel =
    PROCESS_DISPLAY_MODES.find((o) => o.value === processMode)?.label ?? "标准";

  return (
    <>
      <SettingsHeader title="通用" subtitle="基础显示、默认工作空间与操作权限" />

      <div className={styles.body}>
        <section className={styles.card}>
          <div className={styles.gt}>显示</div>
          <div className={styles.row}>
            <div className={styles.rowMain}>
              <div className={styles.lb}>外观</div>
              <div className={styles.ds}>跟随系统时自动切换深浅色</div>
            </div>
            <div className={styles.val}>
              <Segmented
                options={THEME_OPTIONS.map((o) => o.label)}
                value={THEME_OPTIONS.find((o) => o.value === choice)?.label ?? "深色"}
                onChange={(label) => {
                  const opt = THEME_OPTIONS.find((o) => o.label === label);
                  if (opt) setTheme(opt.value);
                }}
              />
            </div>
          </div>
          <div className={styles.row}>
            <div className={styles.rowMain}>
              <div className={styles.lb}>模型调用链</div>
              <div className={styles.ds}>记录每次模型交互与工具调用；聊天内回复始终展示执行过程，关闭时仅隐藏独立「调用链」入口</div>
            </div>
            <div className={styles.val}>
              <Segmented
                options={["关闭", "开启"]}
                value={chainEnabled ? "开启" : "关闭"}
                onChange={(label) => {
                  void setModelChainEnabled(label === "开启");
                }}
              />
            </div>
          </div>
          <div className={styles.row}>
            <div className={styles.rowMain}>
              <div className={styles.lb}>工作步骤展示</div>
              <div className={styles.ds}>控制模型思考、工具调用、工具结果与中间输出的呈现密度：简洁（仅摘要）/ 标准（卡片折叠）/ 详细（卡片展开）/ 完全展开（含内部明细）</div>
            </div>
            <div className={styles.val}>
              <Segmented
                options={PROCESS_DISPLAY_MODES.map((o) => o.label)}
                value={currentLabel}
                onChange={(label) => {
                  const next = PROCESS_DISPLAY_MODES.find((o) => o.label === label);
                  if (next) void setProcessDisplayMode(next.value as ProcessDisplayMode);
                }}
              />
            </div>
          </div>

          <div className={styles.row}>
            <div className={styles.rowMain}>
              <div className={styles.lb}>聊天页面表单展示模式</div>
              <div className={styles.ds}>控制聊天页面里 MCP UI 表单/交互面板的默认展示状态：折叠（收起为占位条）/ 展开（直接展示完整交互 UI）</div>
            </div>
            <div className={styles.val}>
              <Segmented
                options={CHAT_FORM_DISPLAY_MODES.map((o) => o.label)}
                value={CHAT_FORM_DISPLAY_MODES.find((o) => o.value === formMode)?.label ?? "折叠"}
                onChange={(label) => {
                  const next = CHAT_FORM_DISPLAY_MODES.find((o) => o.label === label);
                  if (next) void setChatFormDisplayMode(next.value as ChatFormDisplayMode);
                }}
              />
            </div>
          </div>

          {/* 聊天历史文档展示模式：控制模型回复里本地文档的呈现方式 ——
              预览模式（路径渲染成文档卡片，图片 / Markdown 可展开预览）/
              文本模式（所有可打开的路径地址保持原始文字，不做卡片与缩略图）。
              ★ 只影响**展示**：不改消息内容、也不改变文件本身（文本模式下路径
                退回纯文本，自然就没有「打开文件」按钮了）。真源 = config.yml 的
                `chatDocDisplay`；渲染侧见 components/chat/markdown/MarkdownText.tsx。 */}
          <div className={styles.row}>
            <div className={styles.rowMain}>
              <div className={styles.lb}>聊天历史文档展示模式</div>
              <div className={styles.ds}>
                控制模型回复里本地文档的呈现方式：预览模式把路径渲染成文档卡片，图片与 Markdown 可直接展开查看；文本模式让所有可打开的路径地址保持原始文字，不做卡片与缩略图。
              </div>
            </div>
            <div className={styles.val}>
              <Segmented
                options={CHAT_DOC_DISPLAY_MODES.map((o) => o.label)}
                value={CHAT_DOC_DISPLAY_MODES.find((o) => o.value === docDisplay)?.label ?? "预览模式"}
                onChange={(label) => {
                  const next = CHAT_DOC_DISPLAY_MODES.find((o) => o.label === label);
                  if (next) applyDocDisplay(next.value);
                }}
              />
              {docDisplayFailed ? (
                <span
                  className={styles.gateErr}
                  title="写入失败：本次改动未生效（原因见 app.log 的 dasep-ui.docDisplay 记录）"
                >
                  未保存
                </span>
              ) : null}
            </div>
          </div>

          {/* 执行中追加消息：模型正在执行（思考/工具执行）时，输入框上方的「追加草稿条」点发送后，
              这条消息怎么进当前会话：打断模式 = 在当前步骤边界立即插入（打断正在跑的那一轮）；
              排队模式 = 进 DSH next-turn 队列，当前轮结束后自动作为下一轮处理（本轮读不到）。
              真源 = config.yml 的 `followupMode`（默认 steer=打断，用户口径 2026-11-04）；
              消费在 useChatSession.submit（发送唯一入口）。 */}
          <div className={styles.row}>
            <div className={styles.rowMain}>
              <div className={styles.lb}>执行中追加消息</div>
              <div className={styles.ds}>
                模型正在运行时再发一条消息的处理方式：打断模式在当前步骤边界立即插入，让模型停下当前工作先处理这条；排队模式把消息排进队列，当前任务结束后自动作为下一轮处理（本轮不会读到它）。
              </div>
            </div>
            <div className={styles.val}>
              <Segmented
                options={FOLLOWUP_MODES.map((o) => o.label)}
                value={FOLLOWUP_MODES.find((o) => o.value === followupMode)?.label ?? "打断"}
                onChange={(label) => {
                  const next = FOLLOWUP_MODES.find((o) => o.label === label);
                  if (next) applyFollowupMode(next.value);
                }}
              />
            </div>
          </div>

          {/* 翻译语言：聊天消息「翻译」的**外语一侧** —— 中文 → 本项语言，其它语言 → 简体中文。
              真源 = config.yml 的 `translateLang`（ISO 639-1 代码，默认 en）；
              消费在 host 进程（host/dasep-meta.ts#translateText，自己读 config.yml）。
              ★ 加了语言要同步 host 的 TRANSLATE_LANG_NAMES，否则模型侧会按英文兜底。 */}
          <div className={styles.row}>
            <div className={styles.rowMain}>
              <div className={styles.lb}>翻译语言</div>
              <div className={styles.ds}>
                聊天里点「翻译」时使用的语言：中文内容译成该语言，其他语言内容译成简体中文。默认英语。
              </div>
            </div>
            <div className={styles.val}>
              <select
                className={styles.select}
                value={translateLang}
                onChange={(e) => applyTranslateLang(e.target.value)}
                aria-label="翻译语言"
                style={{ height: 34, overflowY: "auto" }}
              >
                {TRANSLATE_LANGS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
              {translateFailed ? (
                <span
                  className={styles.gateErr}
                  title="写入失败：本次改动未生效（原因见 app.log 的 dasep-ui.translateLang 记录）"
                >
                  未保存
                </span>
              ) : null}
            </div>
          </div>

          {/* 技能自动调用总开关：开启 = 走 DSH 默认逻辑（技能名 + 描述进 <available_skills>，
              模型按匹配自动调用）；关闭 = 禁止任何自动使用（连名字/描述都不进上下文），仅用户
              手敲 /foo 引用才加载。真源 = config.yml 的 `skillAutoInvoke`（默认 false）。
              消费在 DSH 进程侧 host/dasep-skill-auto-invoke.ts（按 mtime 热读），切开关即时生效，
              不必重启 DSH。注意：本开关不拦 / 引用（那是另一条代码路径，tool-skill 第一个
              pre-step 监听器直接注入正文，不走 skill 工具）。 */}
          <div className={styles.row}>
            <div className={styles.rowMain}>
              <div className={styles.lb}>技能自动调用</div>
              <div className={styles.ds}>
                开启时模型会按默认逻辑自动扫描技能（技能名称与描述进入上下文供模型匹配）；关闭后禁止任何自动使用，仅可在输入框手敲 /技能名 显式引用。默认关闭。
              </div>
            </div>
            <div className={styles.val}>
              <Toggle
                on={skillAutoInvoke}
                onChange={(on) => applySkillAutoInvoke(on)}
              />
              {skillAutoInvokeFailed ? (
                <span
                  className={styles.gateErr}
                  title="写入失败：本次改动未生效（原因见 app.log 的 dasep-ui.skillAutoInvoke 记录）"
                >
                  未保存
                </span>
              ) : null}
            </div>
          </div>

          {/* 任务并发阀门：同一时刻允许多少个**任务**在跑（一个会话同时只跑一个任务）。
              超额「排队不拒绝」，空出槽位即补位；关掉它 = 不再排队（并发不受控）—— 文案别写反。
              控件顺序：恢复默认 / 自动提示 → 上限步进器 → 最后是开关（步进器紧挨开关）。
              ★ 开启时落的是**具体数字**（host 按 CPU 算的默认值），所以 config.yml 里
                看到的是 `limit: 8` 而不是 `null`；`null`（按 CPU 自动）只会出现在
                「从没配过」或用户手改的文件里 —— 见 store/gateConfigRules.ts#mergeGateValues。 */}
          <div className={styles.row}>
            <div className={styles.rowMain}>
              <div className={styles.lb}>任务并发阀门</div>
              <div className={styles.ds}>
                控制同一时刻最多允许多少个任务并行执行（一个会话同时只跑一个任务）；超出的任务排队等槽位，一空出就自动开始。关闭后任务不再排队，并发不受控，可能拖垮机器。
              </div>
            </div>
            <div className={styles.val}>
              {gate === null ? (
                <span className={styles.hint}>
                  {gateError === null ? "读取中…" : "读取失败（config.yml 不可读）"}
                </span>
              ) : (
                <>
                  {gate.enabled ? (
                    <>
                      {gate.limit === null ? (
                        <span className={styles.hint}>
                          {gateRuntime === null
                            ? "按 CPU 自动"
                            : `按 CPU 自动（${gateRuntime.cpuCount} 核）`}
                        </span>
                      ) : (
                        <button
                          type="button"
                          className={styles.linkBtn}
                          disabled={gateBusy}
                          title={
                            gateRuntime === null
                              ? "恢复为按 CPU 算出的默认上限"
                              : `恢复为默认上限 ${gateRuntime.defaultLimit}（按 ${gateRuntime.cpuCount} 核算出）`
                          }
                          onClick={() => applyGate({ limit: null })}
                        >
                          恢复默认
                        </button>
                      )}
                      <div
                        className={styles.stepper}
                        {...(gateRuntime === null
                          ? {}
                          : {
                              title: `当前在跑 ${gateRuntime.active} 个会话 · 排队 ${gateRuntime.queue}`,
                            })}
                      >
                        <button
                          type="button"
                          className={styles.stepBtn}
                          disabled={gateBusy || gateLimit <= GATE_LIMIT_MIN}
                          title="减少同时运行的会话数"
                          onClick={() => applyGate({ limit: Math.max(GATE_LIMIT_MIN, gateLimit - 1) })}
                        >
                          −
                        </button>
                        <span className={styles.stepVal}>{gateLimit}</span>
                        <button
                          type="button"
                          className={styles.stepBtn}
                          disabled={gateBusy || gateLimit >= GATE_LIMIT_MAX}
                          title="增加同时运行的会话数（越多越吃配额与机器性能）"
                          onClick={() => applyGate({ limit: Math.min(GATE_LIMIT_MAX, gateLimit + 1) })}
                        >
                          ＋
                        </button>
                      </div>
                    </>
                  ) : (
                    <span className={styles.hint}>不限制并发</span>
                  )}
                  {gateFailed ? (
                    <span
                      className={styles.gateErr}
                      title="写入失败：本次改动未生效（原因见 app.log 的 dasep-ui.gateConfig 记录）"
                    >
                      未保存
                    </span>
                  ) : null}
                  <Toggle on={gate.enabled} onChange={(on) => applyGate({ enabled: on })} />
                </>
              )}
            </div>
          </div>
        </section>

        {/* 长会话：与数字员工 settings 的「长会话」分组**同构但独立** ——
            这里落 config.yml 顶层 `longConversation` 键（员工落在 employeeModule.longConversation，
            各自 schema / 默认值 / 持久化，互不影响）。
            ★ 已接线（as-built 见 docs/dasep/long-conversation.zh.md §L11）：滑动窗口 5 个参数
            （阈值 / 保留比例 / 余量 / 摘要输出上限 / 保留尾部 token 数）由 dev-all 注入 DSH
            **profile patch 顶层**的 compaction-basic（2026-11-06 方案 B；preset 长期未激活，
            旧的「注入 preset 子行」链路已废弃）。改后需重跑 dev-all + 重启 DSH；
            长期记忆开关管 MAIN.md 蒸馏 + 检索注入。 */}
        <section className={styles.card}>
          <div className={styles.gt}>长会话</div>
          {/* #9：保存后立刻把同一组数值补写进 DSH profile patch，这里如实回显结论。
              改的是「装配投影」，所以措辞固定为「需重启 DSH 生效」，不假装热生效。 */}
          {lcSync !== null && (
            <div className={styles.row}>
              <div className={styles.rowMain}>
                <div className={styles.lb}>压缩参数装配</div>
                <div className={styles.ds} title={lcSync.message}>
                  {lcSync.message}
                </div>
              </div>
              <div className={styles.val}>
                <span className={lcSync.changed ? s.okTag : s.hintTag}>
                  {lcSync.changed ? "已写入，重启生效" : "无需改写"}
                </span>
              </div>
            </div>
          )}
          {lc === null ? (
            <div className={styles.row}>
              <div className={styles.rowMain}>
                <div className={styles.lb}>长会话配置</div>
                <div className={styles.ds}>
                  {lcError === null ? "读取中…" : "读取失败（config.yml 不可读）"}
                </div>
              </div>
            </div>
          ) : (
            <>
              {/* 历史摘要：DSH compaction 本就自带 LLM 摘要（默认 80% 触发），
                  本开关是统一控制位 —— P0-2 落地后关掉即停用摘要替换。 */}
              <div className={styles.row}>
                <div className={styles.rowMain}>
                  <div className={styles.lb}>历史摘要</div>
                  <div className={styles.ds}>对话历史过旧时由模型总结成摘要替换旧消息。现状由 DSH 自动压缩（compaction-basic）兜底，本开关是主程序侧统一控制位（P0-2 接线）。默认开启。</div>
                </div>
                <div className={styles.val}>
                  <Toggle
                    on={lc.summary.enabled}
                    onChange={(on) =>
                      applyLongConversation({ ...lc, summary: { ...lc.summary, enabled: on } })
                    }
                  />
                  {lcFailed ? (
                    <span
                      className={styles.gateErr}
                      title="写入失败：本次改动未生效（原因见 app.log 的 dasep-ui.longConversation 记录）"
                    >
                      未保存
                    </span>
                  ) : null}
                </div>
              </div>
              <NumRow
                label="上下文压缩阈值"
                desc="上下文占用达到该比例即触发一次压缩。默认 0.8，沿用 DSH compaction-basic 阈值。"
                value={lc.dialog.slidingWindow.compactionThresholdRatio}
                min={0.5}
                max={0.95}
                decimals={2}
                failed={lcFailed}
                onChange={(v) =>
                  applyLongConversation({
                    ...lc,
                    dialog: {
                      ...lc.dialog,
                      slidingWindow: { ...lc.dialog.slidingWindow, compactionThresholdRatio: v },
                    },
                  })
                }
              />
              <NumRow
                label="保留原文尾部比例"
                desc="压缩时保留最近原文的比例。默认 0.16，与 DSH retainRatio 对齐；填了下面「保留尾部 token 数」后本项不生效。"
                value={lc.dialog.slidingWindow.retainRatio}
                min={0.05}
                max={0.5}
                decimals={2}
                failed={lcFailed}
                onChange={(v) =>
                  applyLongConversation({
                    ...lc,
                    dialog: {
                      ...lc.dialog,
                      slidingWindow: { ...lc.dialog.slidingWindow, retainRatio: v },
                    },
                  })
                }
              />
              <NumRow
                label="压缩预留余量（headroomTokens）"
                desc="压缩预留的 token 余量。DSH 默认 65536，32K 窗口下会让自动压缩永不触发；本项目默认 2048。触发阈值取 min(窗口×比例, 窗口−输出预留−余量)。"
                value={lc.dialog.slidingWindow.headroomTokens}
                min={0}
                max={16384}
                failed={lcFailed}
                onChange={(v) =>
                  applyLongConversation({
                    ...lc,
                    dialog: {
                      ...lc.dialog,
                      slidingWindow: { ...lc.dialog.slidingWindow, headroomTokens: v },
                    },
                  })
                }
              />
              <NumRow
                label="摘要输出上限（maxTokens）"
                desc="生成压缩摘要时 LLM 请求的最大输出 token。DSH 默认跟随余量值，本项目默认 4096（须保证「历史 + 本值」不超过模型上下文窗口）。"
                value={lc.dialog.slidingWindow.maxTokens}
                min={512}
                max={32768}
                failed={lcFailed}
                onChange={(v) =>
                  applyLongConversation({
                    ...lc,
                    dialog: {
                      ...lc.dialog,
                      slidingWindow: { ...lc.dialog.slidingWindow, maxTokens: v },
                    },
                  })
                }
              />
              <NumRow
                label="保留尾部 token 数（retainTokens）"
                desc="压缩后保留最近原文的绝对 token 数。填 0（默认）= 用上面的比例；填大于 0 会盖掉比例，且必须小于触发阈值。"
                value={lc.dialog.slidingWindow.retainTokens}
                min={0}
                max={16384}
                failed={lcFailed}
                onChange={(v) =>
                  applyLongConversation({
                    ...lc,
                    dialog: {
                      ...lc.dialog,
                      slidingWindow: { ...lc.dialog.slidingWindow, retainTokens: v },
                    },
                  })
                }
              />
              <NumRow
                label="摘要段字数上限"
                desc="单段摘要的最大字符数，防止反复压缩后「摘要的摘要」无限膨胀。默认 1200。"
                value={lc.summary.maxChars}
                min={200}
                max={8000}
                failed={lcFailed}
                onChange={(v) =>
                  applyLongConversation({ ...lc, summary: { ...lc.summary, maxChars: v } })
                }
              />
              {/* 长期记忆：主程序任务对话现状无记忆注入（D1），开关默认关；P1-1 检索落地后接线。 */}
              <div className={styles.row}>
                <div className={styles.rowMain}>
                  <div className={styles.lb}>长期记忆</div>
                  <div className={styles.ds}>跨会话长期记忆（事实 / 决策 / 约定）：开启后自动蒸馏进 MAIN.md 并在每轮注入；默认关闭（关 = 不做记忆，行为同现状）。</div>
                </div>
                <div className={styles.val}>
                  <Toggle
                    on={lc.memory.enabled}
                    onChange={(on) =>
                      applyLongConversation({ ...lc, memory: { ...lc.memory, enabled: on } })
                    }
                  />
                  {lcFailed ? (
                    <span
                      className={styles.gateErr}
                      title="写入失败：本次改动未生效（原因见 app.log 的 dasep-ui.longConversation 记录）"
                    >
                      未保存
                    </span>
                  ) : null}
                </div>
              </div>
              {/* 打开 MAIN.md：查看主程序长期记忆蒸馏文件（~/.dasep/storage/MAIN.md）。 */}
              <div className={styles.row}>
                <div className={styles.rowMain}>
                  <div className={styles.lb}>长期记忆文件</div>
                  <div className={styles.ds}>查看主程序跨会话长期记忆（自动蒸馏笔记，存于 MAIN.md）。</div>
                </div>
                <div className={styles.val}>
                  <button
                    type="button"
                    className={styles.wsBtn}
                    onClick={async () => {
                      try {
                        const client = createRpcClient();
                        const info = (await (client as unknown as {
                          getMainMdPath: () => Promise<{ path: string; exists: boolean }>
                        }).getMainMdPath()) as { path: string; exists: boolean };
                        if (!info.exists) {
                          toast("MAIN.md 尚未生成（开启长期记忆后对话一轮即自动创建）", { kind: "info" });
                          return;
                        }
                        const opener = (window as unknown as { __dasepOpenPath?: (p: string) => Promise<boolean> }).__dasepOpenPath;
                        if (typeof opener === "function") {
                          await opener(info.path);
                        } else {
                          toast("无法打开文件：桥不可用", { kind: "error" });
                        }
                      } catch {
                        toast("打开 MAIN.md 失败", { kind: "error" });
                      }
                    }}
                  >
                    打开 MAIN.md
                  </button>
                </div>
              </div>
              <div className={styles.hint}>
                以上 5 项改后需重跑 dev-all（或 --ensure-dsh-env）并重启 DSH 才生效，没有 HMR；「保留尾部 token 数」填 0 时上面的比例才生效，二者互斥。长期记忆默认关（关 = 行为同现状）。完整口径见 docs/dasep/long-conversation.zh.md §L11。
              </div>
            </>
          )}
        </section>

        <section className={styles.card}>
          <div className={styles.gt}>工作空间</div>
          {/* 默认操作权限：**卡片第一行**。新建窗口时输入框下方「授权」的初始档位。
              聊天窗内切档只活到「本次运行」（不写这里）—— 但一旦在聊天窗切过，之后每次提问
              都以那里显示的档为准（重开应用才回到本值），见 hooks/useSessionPermission 的「档位优先级」。 */}
          <div className={styles.row}>
            <div className={styles.rowMain}>
              <div className={styles.lb}>默认操作权限</div>
              <div className={styles.ds}>
                新建聊天窗口时，输入框下方「授权」的初始档位，默认是可写当前工作目录。在聊天窗里切换不会写回这里，但本次运行内每次提问都以聊天窗显示的档为准；重开应用后回到本值。
              </div>
            </div>
            <div className={styles.val}>
              {permDefault === null ? (
                <span className={styles.hint}>读取中…</span>
              ) : (
                <>
                  <Segmented
                    options={PERMISSION_MODES.map((m) => PERMISSION_LABELS[m])}
                    value={PERMISSION_LABELS[permDefault]}
                    onChange={(label) => {
                      const next = PERMISSION_MODES.find((m) => PERMISSION_LABELS[m] === label);
                      if (next) applyDefaultPermission(next);
                    }}
                  />
                  {permFailed ? (
                    <span
                      className={styles.gateErr}
                      title="写入失败：本次改动未生效（原因见 app.log 的 dasep-ui.permission 记录）"
                    >
                      未保存
                    </span>
                  ) : null}
                </>
              )}
            </div>
          </div>
          <div className={styles.row}>
            <div className={styles.rowMain}>
              <div className={styles.lb}>默认工作空间</div>
              <div className={styles.ds}>新会话的默认上下文</div>
            </div>
            <div className={styles.val}>
              <button
                ref={btnRef}
                type="button"
                className={defaultWs ? styles.wsBtn : `${styles.wsBtn} ${styles.wsEmpty}`}
                onClick={() => setWsOpen((v) => !v)}
                title={`点击选择 / 创建默认工作空间 · 当前：${defaultWs?.name ?? workspaceLabel}`}
              >
                <span>{workspaceLabel}</span>
                {ICONS["down"]}
              </button>
            </div>
          </div>
        </section>

        {/* 业务审批：审批状态轮询（2026-11-14 用户口径，单独成块放最下）——
            开关与空闲频率合并成一项联动：开关打开才显示秒数输入，关闭隐藏。
            改动直接保存（无「已保存/未保存」提示，失败落 app.log dasep-ui.approvalPoll）。
            消费在 chat 侧 PermissionAskBar#schedule（每拍现读 + 订阅 store），改完即时生效。 */}
        <section className={styles.card}>
          <div className={styles.gt}>业务审批</div>
          <div className={styles.row}>
            <div className={styles.rowMain}>
              <div className={styles.lb}>审批状态轮询</div>
              <div className={styles.ds}>
                控制聊天页是否在后台定时刷新待审批的授权请求。关闭（默认）时只在进入会话和回合执行期间即时轮询，空闲时不产生任何后台请求；开启后按右侧频率定时刷新。
              </div>
            </div>
            <div className={styles.val}>
              {pollCfg.enabled ? (
                <>
                  <input
                    className={idleBad ? `${s.num} ${s.numBad}` : s.num}
                    type="text"
                    inputMode="numeric"
                    aria-label="审批轮询频率（秒）"
                    title="空闲期轮询间隔（秒），最小 5，最大 3600；回合执行期间始终 800ms 快拍"
                    style={{ width: 72, textAlign: "right" }}
                    value={idleDraft}
                    onChange={(e) => setIdleDraft(e.target.value)}
                    onBlur={commitIdleSec}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        commitIdleSec();
                        e.currentTarget.blur();
                      } else if (e.key === "Escape") {
                        setIdleDraft(String(pollCfg.idleSec));
                        e.currentTarget.blur();
                      }
                    }}
                  />
                  <span className={styles.hint}>秒</span>
                </>
              ) : null}
              <Toggle on={pollCfg.enabled} onChange={(on) => applyApprovalPoll({ enabled: on })} />
            </div>
          </div>
        </section>
      </div>

      {/* 浮层 + 创建项目 + 目录浏览器 + 选择器蒙层：与聊天窗共用同一套（高于设置蒙层 900 浮起） */}
      <WorkspaceFlow
        anchor={btnRef.current}
        open={wsOpen}
        onOpenChange={setWsOpen}
        scope="default"
        zIndex={950}
        placement="top-left"
      />
    </>
  );
}
