/**
 * PermissionAskBar —— 权限授权弹出层（整块覆盖输入区，独立组件）。
 *
 * 链路：模型工具调用被判为需审批（skill-guard 的 `ask`，或围栏提权）→ DSH approval 通道
 * → dasep-approval answerer 挂 pending → 本组件轮询 `approval/pending` 取到 →
 * **复用通用编号卡 QuestionOverlay**（与模型询问确认同一套视觉）整块盖住输入区，
 * **不写入消息列表、不污染上下文**。
 *
 * 2026-11-10 视觉统一 + 三选项：原来是输入框盒内首行的琥珀横条 + 两个按钮，现改为
 * 编号选项卡（① 禁止操作 / ② 始终允许 / ③ 本回合允许，高亮行带 →）。
 * **每个选项都对应后端真实动作**：`approval/respond` 新增可选 `remember='session'`，
 * approval-store 多写一份会话级记忆，skill-guard 询问前直接放行 —— 不是假按钮。
 *
 * ## 按钮按作用域区分（`ask.scope`）
 *
 * | scope | 来源 | 选项 | 说明行 |
 * |---|---|---|---|
 * | `'turn'` | 策略询问（矩阵 `ask` 格） | ① 禁止操作 / ② 始终允许 / ③ **本回合允许** | 三项 |
 * | `'once'` | 沙箱越界提权（vendor 只认一次） | ① 禁止操作 / ② **仅本次允许** | 两项；带 `grantKey` 时三项 |
 *
 * 2026-11-15 v3：fs/shell 自动提权补丁给提权 ask 登记 `grantKey`（`escalation:工具:目录`），
 * 用户点「始终允许」写会话记忆，补丁下次查 `hasGrant` 命中即免弹直接放行 —— 第三项是真实动作。
 * 仍保持两项的提权（模型自发带参重试，无 grantKey）不能许诺「始终」：后端没有记忆格子，
 * 硬摆第三项就是骗人（见 approval-store 的 fail-safe）。这也是「三个」有前提的原因。
 *
 * - 「本回合允许」→ `respond(id, true)` → 本次放行 + 回合记忆，**本回合内同格**不再弹条；
 *   用户下一条消息 = 新回合 → 回合记忆清空，重新开始询问。
 * - 「始终允许」→ `respond(id, true, sessionId, 'session')` → 额外写**会话级**记忆，
 *   跨回合不再挂 ask；换会话 / agent 销毁 / 进程重启即失效，不落盘、不跨会话。
 * - 「禁止操作」→ `respond(id, false)` → 本次拒绝；**不写任何记忆**
 *   （拒绝只否掉那一次，同类操作再次发起仍会问）。
 * - 120s 未操作 → 宿主按「禁止」处理（fail-closed），条自然消失。
 *
 * 会话切走（sessionId 为 null）停止轮询并清空；respond 挂起期间不重复拉取/不重复弹。
 *
 * ## 日志口径（info）
 *
 * 授权链路此前只有 skill-guard 侧的「发起授权询问」一条 info，用户点击之后的
 * 全链路不可见（`approval/respond` 的 debug 在 level=info 下被丢弃）。这里补三条
 * info，与 `dasep-tools`（后端 respond）和 `dasep-approval`（answerer settle）对齐：
 *   - 弹出授权条：id 变化时记一次（同一 id 轮询不重复）；
 *   - 用户点击允许/禁止：`respond` 入口；
 *   - 回应结果：`ok` / `consumed`（consumed=false 即静默失败，是「点了没反应」的判据）。
 */
import { useEffect, useRef, useState } from "react";
import QuestionOverlay, {
  type AskAnswer,
  type AskRequest,
} from "../../../components/QuestionOverlay";
import chat from "../../styles/chat.module.scss";
import { requestFocusTool } from "../../store/toolFocusStore";
import { errorFields } from "../../services/log"
import { getDefaultLogger, type ApprovalAskView } from '@dasep-ai/common'
import type { RpcClient } from "../../services/client";
import { toast } from "@dasep-ai/component";
import {
  setPendingAsks,
  respondApproval,
  hasRespondedApproval,
} from "../../store/approvalPendingStore";
import {
  getApprovalPollConfig,
  initApprovalPollConfig,
  subscribeApprovalPoll,
} from "../../store/approvalPollStore";

const log = getDefaultLogger("dasep-ui.permission-ask");

/**
 * 授权问答超时（ms）——**同步源：dasep-common/src/types/approval-store.ts 的
 * APPROVAL_ASK_TIMEOUT_MS（120_000）**。⚠️ 前端**不能**值导入 dasep-common：
 * 其 dist 含 node:path/node:os 等 Node 内置模块，会拉进 Vite 打包报
 * `"join" is not exported by "__vite-browser-external"`（2026-10-16 已踩）。
 * 故本地镜像常量，改动 dasep-common 该值时需同步这里。
 */
const APPROVAL_ASK_TIMEOUT_MS = 120_000;

/**
 * 轮询「快拍」间隔（ms）：**回合在跑 / 有挂起 ask** 时用 —— 授权条挂起时模型回合在等，
 * 必须及时拿到用户决定。2026-11-14 用户口径：800ms 太密，放宽到 2s（与
 * userQuestionStore#POLL_ACTIVE_MS 同口径）—— 授权条最坏 2s 才亮起，可接受。
 */
const POLL_MS_ACTIVE = 2_000;
/* 慢拍（空闲期）已改由设置项驱动：设置 · 通用 · 审批状态轮询（store/approvalPollStore.ts）。
 * 默认关闭（2026-11-14 用户口径）= 空闲期不排慢拍、零后台请求，只在挂载/切会话拍一拍 +
 * 快拍路径（回合在跑/有挂起 2s）；新回合开始时 working 变化重启轮询 effect，审批条不丢。
 * 开启后空闲期按设置的 idleSec（默认 30s）定时拍 —— 详见 schedule() 与 store 头注释。
 * （自适应节奏的由来：本组件在任何打开的聊天页常驻挂载，原先固定 800ms 一拍 = 1.25 rps
 * 常驻流量，是「点开会话后一堆请求」的主要来源；回合没在跑时不可能冒出新 ask，空拍无收益。） */
/** 倒计时刷新间隔（ms）：条上「剩余 Ns」每秒更新。 */
const TICK_MS = 1_000;

/** 说明行文案（按作用域）。 */
const HINT_TURN = "本回合内同类操作将不再询问";
const HINT_ONCE = "仅本次调用生效";
const HINT_ALWAYS = "本会话内同类操作不再询问（换会话或重启后失效）";
const HINT_DENY = "拒绝本次调用；同类操作再次发起仍会询问";
/** 选项标签（onAnswer 按标签分派动作，别改一处漏一处）。 */
const LABEL_DENY = "禁止操作";
const LABEL_ALWAYS = "始终允许";

interface PermissionAskBarProps {
  /** 组合 RPC 客户端（页面层传入，与 metaRpc 同源）。 */
  rpc: RpcClient;
  /** 当前会话 id（null=不在会话/切走，停止轮询并清空）。 */
  sessionId: string | null;
  /**
   * 本会话是否有回合在跑（决定轮询节奏：真 → 快拍，假且无挂起 ask → 慢拍）。
   * 省略 = 按「在跑」处理（保持旧行为，供未提供该信号的调用方兼容）。
   */
  working?: boolean;
  /**
   * 定位形态：'overlay' = 整块覆盖输入区（默认，须挂在 position:relative 的
   * composerWrap 内）；'inline' = 普通文档流卡片（多选模式下输入区被消息选择条
   * 替换、没有定位容器时用）。
   */
  placement?: 'overlay' | 'inline';
  /**
   * 多会话归属（数字员工群聊用）：只显示 sessionId 命中这里的 ask。
   * 传了它就不走 `sessionId` 单会话快路径 —— 轮询拉全部 pending 后前端按集合过滤，
   * 因为群聊里一条 ask 可能来自任意一个员工会话，而 `approval/pending` 只认单个 sessionId。
   * 主聊天 / 单聊不传（保持后端按会话过滤）。
   */
  scopes?: readonly (string | null | undefined)[];
  /**
   * 「允许管家代批」设置（群聊专用）：开启时弹层补一句「管家代批后本条自动关闭」。
   * 代批由后端 `approval_decide` 完成 —— 它 settle 掉 pending，本组件下一拍轮询到
   * 列表为空即自动消失，不需要前端模拟点击或手动隐藏；关闭时弹层一直等真人点。
   */
  proxyEnabled?: boolean;
}

export default function PermissionAskBar({ rpc, sessionId, working = true, placement = 'overlay', scopes, proxyEnabled = false }: PermissionAskBarProps) {
  // 轮询到的 pending 列表（本地副本；同时写入共享 store 供卡片/其它消费方读取）。
  const [list, setList] = useState<readonly ApprovalAskView[]>([]);
  // 群聊传 scopes（多会话），主聊天 / 单聊不传（单会话走后端过滤）。
  // ⚠️ scopes 常是行内字面量，必须归一成稳定字符串再进 effect 依赖，否则每渲染都重启轮询。
  const multiScope = scopes !== undefined;
  const scopeKey = multiScope
    ? scopes.filter((s): s is string => typeof s === 'string' && s !== '').join('\u0000')
    : '';
  // ⚠️ 2026-10-16 用户诉求：授权提示统一放在「输入框上方紧挨着的条」——显示本会话**全部**
  // ask（含 callId 的），ToolCard 不再内嵌审批按钮（避免双显与「消息区中间出条」）。
  // 多会话模式下 list 已按 scopes 过滤过，不再二次按单一 sessionId 过滤。
  const fallback = multiScope ? list : list.filter((a) => a.sessionId === sessionId);
  const ask = fallback[0] ?? null;
  const pendingCount = fallback.length;
  // 回应挂起中：期间不轮询拉新、不重复弹（连点防抖）。
  const answeringRef = useRef(false);
  // 已记过「弹出授权条」的 id：同一 id 反复轮询只记一条；
  // id 变化（含同回合第二次 ask，如沙箱提权）会再记一条 —— 正是排查「两次 ask」的线索。
  const loggedAskIdRef = useRef<string | null>(null);
  // 上一轮轮询到的 ask id 集合：对比当前轮 → 识别「从 pending 消失」的 ask（被回应/超时）。
  const prevIdsRef = useRef<ReadonlySet<string>>(new Set());
  // 倒计时驱动：条上「剩余 Ns」每秒重渲染（轮询本身不保证每秒触发）。
  const [nowTick, setNowTick] = useState(() => Date.now());

  useEffect(() => {
    const t = window.setInterval(() => setNowTick(Date.now()), TICK_MS);
    return () => window.clearInterval(t);
  }, []);

  // 审批轮询配置（设置 · 通用 · 审批状态轮询）：挂载时补一次幂等读取（inited 去重，
  // 不会重复打 config 桥；启动期别处已 init 过则这里立刻拿到真实值）。
  useEffect(() => {
    void initApprovalPollConfig();
  }, []);

  useEffect(() => {
    if (!sessionId && !multiScope) {
      // 会话切走：清空本地兜底列表（共享 store 保留 —— ToolCard 按 callId 锚定的存量 ask
      // 不随条卸载消失；若此处也 setPendingAsks([])，选择模式/切走会连带清掉卡片审批按钮，
      // 见 2026-10-16 清单 A 洞 3）。
      setList([]);
      return;
    }
    // 多会话模式：把稳定 key 还原成集合，effect 不直接依赖行内数组引用。
    const allowed = multiScope ? new Set(scopeKey === '' ? [] : scopeKey.split('\u0000')) : null;
    let alive = true;
    let stopped = false;
    let timer: number | undefined;
    /** 本拍是否拉到挂起 ask —— 与 `working` 一起决定下一拍节奏（见文件头慢拍说明）。 */
    let hasPending = false;
    const poll = async () => {
      if (!alive || answeringRef.current) return;
      try {
        // 单会话：后端按 sessionId 过滤；多会话：拉全部后前端按 scopes 过滤
        // （群聊里 ask 来自任意一个员工会话，后端只认单个 sessionId）。
        const raw = await rpc.approvalPending(multiScope ? undefined : (sessionId ?? undefined));
        if (!alive) return;
        const fetched = allowed === null ? raw : raw.filter((a) => allowed.has(a.sessionId));
        // C / 超时反馈：识别「从 pending 消失」的 ask —— 未被本进程回应过、且已超时，
        // 说明是后端 120s 超时 settle（按禁止处理）→ 用户无感等待后会静默失败，必须 toast。
        // 已回应消失（本条/卡片点过）由 respondedIds 排除，不误报。
        const curIds = new Set(fetched.map((a) => a.id));
        const nowMs = Date.now();
        for (const gone of list.filter((a) => !curIds.has(a.id))) {
          // 失效时刻以后端给的 expiresAt 为准（数字员工的「无 UI 会话」是 30 分钟，
          // 写死 120s 会把还活着的请求误报成超时）。老数据没有该字段时回落本地常量。
          const deadline = gone.expiresAt ?? gone.askedAt + APPROVAL_ASK_TIMEOUT_MS;
          if (
            hasRespondedApproval(gone.id) === false &&
            nowMs >= deadline
          ) {
            log.warn("授权请求超时（后端已按禁止处理）", {
              op: "ask-timeout",
              where: "components/chat/PermissionAskBar.tsx#poll",
              fields: { sessionId, id: gone.id, toolName: gone.toolName, waitedMs: nowMs - gone.askedAt },
            });
            toast(`「${gone.toolName}」的授权请求已超时，已按禁止处理，请重新发起操作`, { kind: "error" });
          }
        }
        prevIdsRef.current = curIds;
        // 写入共享 store（按会话分组合并）：供 ToolCard 按 callId 锚定渲染审批按钮
        // （C / 审批锚回工具卡；多会话并发时只更新本会话分组，见 store 注释）。
        if (allowed === null) {
          setPendingAsks(sessionId ?? '', fetched);
        } else {
          // 按 ask 自己的会话分组合并：只更新本页 scopes 命中的分组，其它会话的 ask 不被挤掉。
          for (const sid of allowed) setPendingAsks(sid, fetched.filter((a) => a.sessionId === sid));
        }
        setList(fetched);
        // 节奏依据：有待审 ⇒ 下一拍快拍（用户决定要跟手）。
        hasPending = fetched.length > 0;
        // 锚定到对应工具卡：新 ask 带 callId 时，复用任务中心同款 focus 机制（toolFocusStore）
        // 把对应 ToolCard 滚动进视口并高亮，方便用户对照目标操作；callId 缺失的旧来源 /
        // 沙箱提权（仅凭 toolName 无法精确锚定）跳过，仅靠文字提示区分。同 id 轮询不重复触发。
        const first = allowed === null ? (fetched.find((a) => a.sessionId === sessionId) ?? null) : (fetched[0] ?? null);
        if (first !== null && first.callId && loggedAskIdRef.current !== first.id) {
          loggedAskIdRef.current = first.id;
          log.info("弹出授权条（兜底）", {
            op: "ask",
            where: "components/chat/PermissionAskBar.tsx#poll",
            fields: {
              sessionId,
              id: first.id,
              toolName: first.toolName,
              scope: first.scope,
              reason: first.reason,
              callId: first.callId,
              total: fetched.length,
            },
          });
          requestFocusTool(first.callId);
        }
      } catch {
        // 通道瞬断/服务未就绪：保持现状，下一轮再试（不弹错误打断用户）。
      }
    };
    /**
     * 排下一拍：回合在跑或有挂起 ask ⇒ 快拍；都否 ⇒ 慢拍（设置 · 通用 · 审批状态轮询）。
     * 关闭（默认）时**不排慢拍** —— 空闲期零后台请求，循环停摆；新回合开始时 working
     * 变化重启本 effect（deps 含 working）立即拍一拍，配置订阅（下方）也会在开关
     * 打开时唤醒循环。先清旧定时器，避免改配置时新旧两拍堆叠。
     */
    const schedule = (): void => {
      if (stopped || !alive) return;
      if (timer !== undefined) window.clearTimeout(timer);
      const fast = working || hasPending;
      if (fast) {
        timer = window.setTimeout(() => void run(), POLL_MS_ACTIVE);
        return;
      }
      const cfg = getApprovalPollConfig();
      if (cfg.enabled) {
        timer = window.setTimeout(
          () => void run(),
          Math.max(POLL_MS_ACTIVE, cfg.idleSec * 1000),
        );
      }
      // 关闭（默认）：不排慢拍（见文件头「慢拍已改由设置项驱动」说明）。
    };
    const run = async (): Promise<void> => {
      await poll();
      schedule();
    };
    // 配置变化：立刻重拍一拍 —— 开关打开时唤醒已停摆的空闲循环；改频率 / 关闭时
    // 本拍照常，下一拍按新配置走（订阅随 effect 卸载退订）。
    const unsubPollCfg = subscribeApprovalPoll(() => {
      if (!stopped && alive && !answeringRef.current) void run();
    });
    // 立即跑一拍（挂载 / 切会话时立刻拿到存量待审，慢拍不影响首屏）。
    void run();
    return () => {
      alive = false;
      stopped = true;
      unsubPollCfg();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [rpc, sessionId, working, multiScope, scopeKey]);

  /** remember='session' 即第三个选项「始终允许」；省略 = 只写回合记忆。 */
  const respond = async (allow: boolean, remember?: 'session') => {
    if (!ask || answeringRef.current) return;
    answeringRef.current = true;
    // 快照当前 ask：await 期间 list 更新不影响本条日志的字段。
    const target = ask;
    log.info(
      allow
        ? remember === "session" ? "用户点击「始终允许」（兜底条）" : "用户点击「允许」（兜底条）"
        : "用户点击「禁止操作」（兜底条）",
      {
        op: remember === "session" ? "grant-session" : allow ? "grant" : "reject",
        where: "components/chat/PermissionAskBar.tsx#respond",
        fields: { sessionId, id: target.id, toolName: target.toolName, scope: target.scope, remember: remember ?? "turn" },
      },
    );
    try {
      // ⚠️ consumed=false / ok=false 的「已失效」提示与 toast 已下沉到 store/approvalPendingStore
      // #respondApproval 统一出口（卡片与兜底条共用，见 2026-10-16 卡片静默修复）；这里不再
      // 各自 toast，避免同一次点击双弹。只保留日志与乐观移除。
      // 带本方 sessionId 做归属校验（2026-10-29）：后端 session-mismatch 时**不消费**，
      // 那条 ask 仍归它自己的会话 —— 防多会话并发下「A 的条批掉 B 的请求」。
      // 单会话带页面 sessionId 做归属校验（防 A 条批掉 B 的请求）；多会话（群聊）里 ask
      // 属于某个员工会话，必须带它自己的 sessionId，否则后端判 session-mismatch 不消费。
      const respondScope = multiScope ? target.sessionId : (sessionId ?? undefined);
      const res = await respondApproval(target.id, allow, respondScope, remember);
      log.info("授权回应已提交（兜底条）", {
        op: "respond-done",
        where: "components/chat/PermissionAskBar.tsx#respond",
        fields: {
          sessionId,
          id: target.id,
          toolName: target.toolName,
          scope: target.scope,
          remember: remember ?? "turn",
          ok: res?.ok,
          consumed: res?.consumed,
          ...(res?.error !== undefined ? { error: res.error } : {}),
        },
      });
      // 乐观移除：点击后立即从兜底条消失（store 下一轮轮询也会校正）。
      setList((prev) => prev.filter((a) => a.id !== target.id));
    } catch (err) {
      log.warn("回应授权失败", {
        op: "respond",
        where: "components/chat/PermissionAskBar.tsx#respond",
        fields: errorFields(err, { sessionId, id: target.id }),
      });
    } finally {
      answeringRef.current = false;
    }
  };

  if (!ask) return null;
  const text = ask.displayReason?.zh ?? ask.reason;
  // 作用域决定「允许」文案 + 选项数量：策略询问可记整回合 / 整会话；围栏提权
  // （vendor 只认本次）2026-11-15 起也支持「始终允许」——补丁给提权 ask 登记了
  // grantKey（escalation:工具:目录），批准后写会话记忆、同类越界免弹；没有
  // grantKey 的提权（模型自发带参重试）仍保持两项，绝不许诺做不到的事。
  const turnScoped = ask.scope === "turn";
  const rememberable = ask.grantKey !== undefined;
  const allowLabel = ask.escalation
    ? rememberable
      ? "仅本次允许"
      : "提权·仅本次允许"
    : turnScoped
      ? "本回合允许"
      : "仅本次允许";
  const deadline = ask.expiresAt ?? ask.askedAt + APPROVAL_ASK_TIMEOUT_MS;
  const remain = Math.ceil((deadline - nowTick) / 1000);
  // 排队提示：并发安全工具（如 web_fetch 同批多个调用）会同时挂多个 ask，卡片一次只显示
  // 第一条，其余在超时前依次询问 —— 显式告知剩余数量，避免用户误以为只有一条。
  const queueNote = pendingCount > 1 ? `还有 ${pendingCount - 1} 个待授权，将依次询问` : null;

  // 顺序对齐截图：① 拒绝 ② 始终允许 ③ 允许（默认高亮第一项 = 拒绝，Enter 也走拒绝，
  // 危险操作不会因为顺手回车被放行）。「始终允许」在有 grantKey 时出现（策略询问 +
  // v3 提权 ask + provider 目录/文件权限）。
  const denyOption = { label: LABEL_DENY, description: HINT_DENY };
  const allowOption = { label: allowLabel, description: turnScoped ? HINT_TURN : HINT_ONCE };
  // 文件编辑的 grantKey 是「一文件一档」，不能让用户误以为点了之后所有编辑都不再问。
  const alwaysHint =
    ask.grantKey?.startsWith('provider:file_edit:') === true
      ? "本会话内不再询问该文件的编辑（换会话或重启后失效）"
      : HINT_ALWAYS;
  const options = rememberable
    ? [denyOption, { label: LABEL_ALWAYS, description: alwaysHint }, allowOption]
    : [denyOption, allowOption];

  const request: AskRequest = {
    id: ask.id,
    sessionId: ask.sessionId,
    title: `检测到需要授权的操作 · ${ask.toolName}`,
    description: text,
    // 原因常是 shell 命令 / 文件路径：等宽单行截断，贴近截图里那行命令。
    descriptionMono: /[/\\[]|(?:^|\s)(?:find|grep|echo|rm|cat|sed|node|pnpm|git)\b/.test(text),
    questions: [
      {
        id: ask.id,
        question: `工具 ${ask.toolName} 请求授权`,
        options,
        multiSelect: false,
      },
    ],
    expiresAt: deadline,
  };

  /** 编号卡的答案 → 三种动作；空选择 / 未知标签按拒绝处理（fail-closed）。
   *  LABEL_ALWAYS 只在 rememberable（有 grantKey）时出现在选项里，这里不必再判 scope。 */
  const onAnswer = (answer: AskAnswer): Promise<void> => {
    const picked = answer.answers[0]?.selected ?? [];
    if (picked.includes(LABEL_ALWAYS)) return respond(true, "session");
    if (picked.includes(allowLabel)) return respond(true);
    return respond(false);
  };

  return (
    <QuestionOverlay
      request={request}
      onAnswer={onAnswer}
      // 审批没有「跳过」语义：不传 onSkip → 不显示 ✕、Esc 不跳过；
      // 超时由后端按禁止处理，用户不会误以为已经放过。
      placement={placement}
      customEnabled={false}
      pager={false}
      clickToSubmit
      elevated
      footerNote={
        <>
          <span>{remain > 0 ? `剩余 ${remain}s 未回应将自动禁止` : "即将超时（将自动禁止）"}</span>
          {ask.escalation && <span className={chat.permissionAskEscalationHint}>⚠️ 临时完全访问，仅本次</span>}
          {queueNote !== null && <span>{queueNote}</span>}
          {/* 管家代批成功后 pending 被 settle，下一拍轮询列表为空 → 本弹层自动消失。 */}
          {proxyEnabled && <span>管家可代批，通过后本条自动关闭</span>}
        </>
      }
    />
  );
}
