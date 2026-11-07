/**
 * useTurns —— 把扁平的 messages + chain 聚合成「轮次」。
 *
 * 一轮 = 一个用户提问 + 后续所有模型处理（思考 / 工具调用 / 工具结果 / 临时输出）
 * + 最终 AI 回复。渲染层按轮次分组：用户气泡 → 执行过程块 → AI 正文气泡。
 *
 * 不污染 useChatSession 的数据流：只在渲染层做分组，chain 里的 prompt 条目
 * （用户提问本身）不进入执行过程块——用户气泡已经表达了提问。
 */
import { useMemo, useRef } from "react";
import type { ChatMessage, ChainEntry } from "../useChatSession";

/** 一轮里的一个执行步骤（从 chain 过滤掉 prompt / attempt 失败重试等噪声）。 */
export interface TurnStep {
  seq: number;
  at: number;
  kind: "reply" | "tool" | "toolResult";
  title: string;
  detail: string;
  callId: string | null;
}

export interface Turn {
  /** 本轮的用户消息（可能为 null——流式刚开始还没有用户消息定稿时）。 */
  userMsg: ChatMessage | null;
  /** 本轮的 AI 消息（正文气泡；含 reasoning）。 */
  aiMsg: ChatMessage | null;
  /**
   * 补充 AI 回复 —— **2026-11-04 晚起恒为空**（保留字段兼容渲染层）。
   *
   * 历史沿革：曾把 steer 追加后的模型输出放这里、在主回复后连续渲染，结果用户看到
   * 「两段明显是两次回复」。定版改为 WorkBuddy 口径：本轮正文只留**追加之后**的最终
   * 答复（见下面 suppressed 分支），追加之前的半截输出降级进执行过程，因此不再需要
   * 额外的正文段。ChatHistory 仍按 `extraMsgs` 渲染（空数组即无输出）。
   */
  extraAiMsgs: ChatMessage[];
  /** 本轮所有模型回复的思考过程，按出现顺序每条一条（标题 + 内容）。
   *  渲染时第一条作为「思考过程」主条目，其余与它同级、各自独立展开。 */
  reasonings: { title: string; detail: string; at: number }[];
  /** 预 slice 的「其余思考过程」（第一条已作为主条目）。渲染直接用、不再 slice，
   *  保证引用稳定 → MessageRow React.memo 有效（流式时只重渲染变化的那一轮）。 */
  extraReasonings: { title: string; detail: string; at: number }[];
  /** 执行过程步骤（思考 + 工具调用 + 工具结果 + 临时输出）。 */
  steps: TurnStep[];
  /** 是否正在流式输出（决定折叠/展开态）。 */
  streaming: boolean;
  /** 该轮是否正在执行（当前活跃轮次；供「思考执行」折叠块三级折叠判断）。 */
  active: boolean;
  /** 模型是否正在输出最终答案（非思考/工具阶段）：true 时折叠一级（整块收起）。
   *  区别于 streaming：streaming 在思考（reasoning）流式阶段即为 true，finalAnswer 仅在
   *  最终正文开始输出（AI 消息出现非空 text）时才为 true。 */
  finalAnswer: boolean;
}

/** 正常轮次的 extraAiMsgs（无补充回复）：共享空数组常量，保证引用稳定 → 轮次缓存可复用。 */
const EMPTY_AI_LIST: ChatMessage[] = [];

/**
 * 把 messages（扁平 user/ai 交替）+ chain（扁平事件流）聚合成轮次。
 *
 * 一轮 = 一个用户提问 + 后续所有模型处理（思考 / 工具调用 / 工具结果 / 临时输出）
 * + 最终 AI 回复。
 *
 * 轮次边界以 messages 里的**真实用户消息**为准（user 消息 + 其后所有 ai 消息）。
 * chain 里的执行步骤（reply / tool / toolResult）按 `seq` 归属到最近的用户轮次，
 * 而**不用 chain 的 prompt 切分轮次**——因为 chain 的 prompt 可能包含注入上下文
 * （系统注入的 user/message 也会被映射成 prompt，数量往往多于渲染出来的真实用户消息），
 * 用它切分会导致真实轮次的步骤错位为空。
 */
export function useTurns(
  messages: readonly ChatMessage[],
  chain: readonly ChainEntry[],
  streaming: boolean,
  working: boolean,
): Turn[] {
  // 轮次对象缓存（局部渲染支撑）：
  // - chain 引用未变化 → userMsg/aiMsg 引用相同的轮次复用旧 turn 对象，
  //   使历史轮次的 turn / reasonings / extraReasonings / steps 引用保持稳定，
  //   配合 MessageRow React.memo：流式高频帧只重渲染变化的那一轮（局部渲染）。
  // - chain 变化（历史 chain 按需加载）→ 整批失效重建，steps 归属必须重新算。
  const turnCacheRef = useRef(new Map<string, Turn>());
  const chainRef = useRef(chain);
  const chainChanged = chain !== chainRef.current;
  chainRef.current = chain;

  return useMemo(() => {
    // 1. 按 messages 生成轮次：一个 user + 其后所有 ai = 一轮；开头 ai（欢迎语）单独成轮。
    //    **打断（steer）模式追加消息（ChatMessage.suppressed）不切轮、不显示气泡**——产品定版，
    //    2026-11-04 用户二次确认「打断模式不允许显示追问的问题」。其后的模型回复并入前一个
    //    真实轮次的 extraAiMsgs，由 MessageRow 在操作行**之前**连续渲染 → 操作行落在整块
    //    回复最底部（不再卡在两段输出中间）。
    const turns: Turn[] = [];
    // 有 userMsg 的轮次的锚点 seq（用于把 chain 步骤按 seq 归属）。
    const userAnchors: { turnIdx: number; seq: number | null }[] = [];
    let i = 0;
    while (i < messages.length) {
      const m = messages[i];
      if (m.role === "user") {
        // 打断/注入续跑模式（steer）追加消息：不切轮、气泡不显示（产品定版）。
        // 2026-11-04 晚定版为「WorkBuddy 同款」呈现：
        //   - 追加消息本身隐藏（不进正文，避免"用户又问了一句"的错觉）；
        //   - 本轮正文 = **追加之后**产生的那条模型输出（step 边界 claim 后继续跑出来的最终答复）；
        //   - 追加之前那几段半截输出降级为「执行过程 · 模型回复」（与 WorkBuddy 把中间输出
        //     收进过程区一致），不再作为第二段答复摆在正文里 → 整轮只呈现一段连续答复。
        // 实现：把 prev.aiMsg 换成 aiList 的最后一条（无新增输出时保持原值）。
        if (m.suppressed === true && turns.length > 0) {
          const prevIdx = turns.length - 1;
          const prev = turns[prevIdx];
          let j = i + 1;
          while (j < messages.length && messages[j].role === "ai") j++;
          const aiList = messages.slice(i + 1, j);
          const addReasonings = aiList
            .filter((a): a is ChatMessage & { reasoning: string } =>
              typeof a.reasoning === "string" && a.reasoning.trim().length > 0,
            )
            .map((a) => ({ title: "深度思考", detail: a.reasoning, at: a.at.getTime() }));
          const reasonings = [...prev.reasonings, ...addReasonings];
          const lastAi = [...aiList].reverse().find((a) => a.text.trim() !== "") ?? prev.aiMsg;
          turns[prevIdx] = {
            ...prev,
            aiMsg: lastAi,
            reasonings,
            extraReasonings: reasonings.slice(1),
          };
          i = j;
          continue;
        }
        // 找紧跟的 ai 消息（可能有多个——中间输出 + 最终回复，取最后一个有 text 的）。
        let ai: ChatMessage | null = null;
        let j = i + 1;
        while (j < messages.length && messages[j].role === "ai") {
          ai = messages[j];
          j++;
        }
        // 思考过程：把每次模型回复的 reasoning 单独记一条（不合并），渲染时与「思考过程」同级。
        const aiList = messages.slice(i + 1, j);
        const reasonings = aiList
          .filter((a): a is ChatMessage & { reasoning: string } =>
            typeof a.reasoning === "string" && a.reasoning.trim().length > 0,
          )
          .map((a) => ({ title: "深度思考", detail: a.reasoning, at: a.at.getTime() }));
        turns.push({
          userMsg: m,
          aiMsg: ai,
          extraAiMsgs: EMPTY_AI_LIST,
          reasonings,
          extraReasonings: reasonings.slice(1),
          steps: [],
          streaming: false,
          active: false,
          finalAnswer: false,
        });
        userAnchors.push({ turnIdx: turns.length - 1, seq: m.seq ?? null });
        i = j;
      } else {
        const reasonings =
          typeof m.reasoning === "string" && m.reasoning.trim().length > 0
            ? [{ title: "深度思考", detail: m.reasoning, at: m.at.getTime() }]
            : [];
        turns.push({
          userMsg: null,
          aiMsg: m,
          extraAiMsgs: EMPTY_AI_LIST,
          reasonings,
          extraReasonings: reasonings.slice(1),
          steps: [],
          streaming: false,
          active: false,
          finalAnswer: false,
        });
        i++;
      }
    }

    // 2. 把 chain 的 reply / tool / toolResult 按 seq 归属到最近的用户轮次。
    //    chain 的 prompt（含注入上下文）不参与切分，只作为噪声跳过。
    if (userAnchors.length > 0) {
      for (const e of chain) {
        // 白名单：只有 reply / tool / toolResult 是「执行步骤」。prompt（提问）、inject
        // （注入上下文）、request（系统提示 / 工具定义底座）、attempt（失败重试）都是描述
        // 「请求怎么发出去的」元信息，进执行块只会变成噪声。
        if (e.kind !== "reply" && e.kind !== "tool" && e.kind !== "toolResult") continue;
        // 找 e.seq 归属：第一个 user.seq > e.seq 的轮次的前一轮；超出所有 user.seq 归最后一轮。
        let idx = userAnchors.length - 1;
        for (let k = 0; k < userAnchors.length; k++) {
          const s = userAnchors[k].seq;
          if (s !== null && e.seq <= s) {
            idx = k - 1;
            break;
          }
        }
        if (idx < 0) continue; // 在第一个用户提问之前（前置噪声），丢弃
        turns[userAnchors[idx].turnIdx].steps.push({
          seq: e.seq,
          at: e.at,
          kind: e.kind as TurnStep["kind"],
          title: e.title,
          detail: e.detail,
          callId: e.callId,
        });
      }
    }

    // 3. 活跃轮 / 最终答案标记（先于去重：中间输出的「收回气泡」要参与去重判定）。
    if (streaming && turns.length > 0) {
      turns[turns.length - 1].streaming = true;
    }
    if (working && turns.length > 0) {
      turns[turns.length - 1].active = true;
    }
    // 4. 流式阶段不再猜「最终答案」（2026-11-07 照搬 DSH assistant-step 节点流）：
    //    text 块正在输出时无法区分中间输出与最终答复 —— `finish.reason.kind`
    //    （tool-calls / stop）要等正文流完才到。旧判据靠「最后一步是不是 tool」猜，
    //    aiMsg 未定稿（seq=null）时退化成「最后一步不是 tool 就算最终答案」：
    //    中间正文一到 → finalAnswer=true → 正文冒到气泡 + 执行块整块折叠；
    //    下一步 tool/call 到达 → finalAnswer=false → 气泡正文被第 5 步撤回 + 整块展开。
    //    这就是真机反馈「中间产生好几次正文、展示完就没有、继续思考」的直接成因，
    //    也让 MessageRow 反复挂载/卸载，看起来「一次出来多个、中间没有动态」。
    //    现在流式期间 finalAnswer 恒 false，且**不再撤回 aiMsg**：轮次对象与
    //    MessageRow 全程稳定挂载；流式正文直接由气泡逐字显示（2026-11-07 二次定版，
    //    不再先叠加成过程行、定稿后再挪到气泡），最终答复定稿后气泡原地不动
    //    （isFinalReply），不必等 active=false，避免定稿到 turn/end 的空窗。
    if (streaming && turns.length > 0) {
      turns[turns.length - 1].finalAnswer = false;
    }

    // 5. 旧实现在这里把「中间输出」的 aiMsg 置 null（从气泡撤掉）。已废弃：
    //    撤回会让 MessageRow 整块卸载 → 执行块跟着消失/重建（走无 AI 消息兜底分支），
    //    正是闪动的来源。改由 ChatHistory#showBubble 精确控制气泡（流式逐字显示、
    //    定稿后按最终答复 / 中间输出分流），轮结束后 aiMsg 自然就是最后一条定稿答复。

    // 6. 已渲染为正文的 reply（aiMsg / extraAiMsgs）不进折叠块：其正文已展示给用户，
    //    折叠块内不重复；中间的模型回复（临时输出，非正文）仍保留。
    //    覆盖两种轮：正常轮（最后一条 reply = 主回复，移除）与打断轮（主回复 + 并入的
    //    补充回复都渲染了正文，对应 reply 一并移除 —— 否则打断前的回复会在折叠块重复）。
    for (const turn of turns) {
      const steps = turn.steps;
      if (steps.length === 0) continue;
      const renderedSeqs = new Set<number>();
      for (const a of [turn.aiMsg, ...turn.extraAiMsgs]) {
        if (a !== null && a.seq !== null) renderedSeqs.add(a.seq);
      }
      const kept: TurnStep[] = [];
      for (const s of steps) {
        if (s.kind === "reply" && renderedSeqs.has(s.seq)) continue;
        kept.push(s);
      }
      turn.steps = kept;
    }

    // 7. 轮次对象复用（局部渲染）：chain 未变化时，userMsg/aiMsg 引用均相同的轮次
    //    直接复用缓存中的旧 turn 对象（reasonings/extraReasonings/steps 引用保持稳定）。
    //    流式那一轮（aiMsg 为 stream 条目、每帧重建）引用必不同 → 不会误复用，标记照常生效；
    //    chain 变化（历史 chain 加载）→ 整批新建，steps 归属重新算。
    const cache = turnCacheRef.current;
    const out: Turn[] = [];
    const keys = new Set<string>();
    for (const t of turns) {
      const key = t.userMsg?.id ?? t.aiMsg?.id ?? "";
      if (key !== "") {
        keys.add(key);
        if (!chainChanged) {
          const prev = cache.get(key);
          // extraAiMsgs 引用变化（打断补充回复到达/更新）也必须触发重建，否则旧 turn 缺补充段。
          if (
            prev !== undefined &&
            prev.userMsg === t.userMsg &&
            prev.aiMsg === t.aiMsg &&
            prev.extraAiMsgs === t.extraAiMsgs &&
            prev.reasonings === t.reasonings
          ) {
            out.push(prev);
            continue;
          }
        }
        cache.set(key, t);
      }
      out.push(t);
    }
    // 清理已不在视图的轮次缓存（消息被隐藏 / 会话切换），防泄漏。
    for (const k of [...cache.keys()]) {
      if (!keys.has(k)) cache.delete(k);
    }
    return out;
  }, [messages, chain, streaming, working, chainChanged]);
}
