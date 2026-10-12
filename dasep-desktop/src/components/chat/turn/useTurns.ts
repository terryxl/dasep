/**
 * useTurns —— 把扁平的 messages + chain 聚合成「轮次」。
 *
 * 一轮 = 一个用户提问 + 后续所有模型处理（思考 / 工具调用 / 工具结果 / 临时输出）
 * + 最终 AI 回复。渲染层按轮次分组：用户气泡 → 执行过程块 → AI 正文气泡。
 *
 * 不污染 useChatSession 的数据流：只在渲染层做分组，chain 里的 prompt 条目
 * （用户提问本身）不进入执行过程块——用户气泡已经表达了提问。
 */
import { useMemo } from "react";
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
  /** 执行过程步骤（思考 + 工具调用 + 工具结果 + 临时输出）。 */
  steps: TurnStep[];
  /** 是否正在流式输出（决定折叠/展开态）。 */
  streaming: boolean;
}

/**
 * 把 messages（扁平 user/ai 交替）+ chain（扁平事件流）聚合成轮次。
 *
 * 策略：按 chain 里的 `prompt` 条目切分轮次边界；每个 prompt 之后、下一个 prompt
 * 之前的 chain 条目 = 本轮步骤。messages 按出现顺序配对：第 N 个 user 消息对应
 * 第 N 轮，其后紧跟的 ai 消息 = 本轮 AI 回复。
 *
 * 流式中的 stream:* 消息也纳入对应轮次。
 */
export function useTurns(
  messages: readonly ChatMessage[],
  chain: readonly ChainEntry[],
  streaming: boolean,
): Turn[] {
  return useMemo(() => {
    // 1. 按 prompt 切分 chain 为轮次
    const turnSteps: TurnStep[][] = [[]];
    for (const e of chain) {
      if (e.kind === "prompt") {
        turnSteps.push([]);
        continue;
      }
      if (e.kind === "attempt") continue;
      turnSteps[turnSteps.length - 1].push({
        seq: e.seq,
        at: e.at,
        kind: e.kind as TurnStep["kind"],
        title: e.title,
        detail: e.detail,
        callId: e.callId,
      });
    }
    // 第一个 prompt 之前的条目（greeting 等）不属于任何用户问答轮次，直接丢弃。
    // 不管它是否为空——只要第一个 chain 条目不是 prompt，它就属于"前置噪声"。
    if (chain.length > 0 && chain[0].kind !== "prompt") {
      turnSteps.shift();
    } else if (turnSteps.length > 0 && turnSteps[0].length === 0) {
      turnSteps.shift();
    }

    // 2. 把 messages 按 user/ai 交替配对
    //    一个 user 消息后面紧跟的 ai 消息 = 一轮。流式 stream:* 也算 ai。
    //    开头的 AI 问候（无前置 user）不消耗 turnSteps 槽位，steps 为空。
    const turns: Turn[] = [];
    let stepIdx = 0; // 只在有 userMsg 的轮次上递增，与 chain 的 prompt 切分对齐
    let i = 0;
    while (i < messages.length) {
      const m = messages[i];
      if (m.role === "user") {
        // 找紧跟的 ai 消息（可能有多个——中间回复 + 最终回复，取最后一个有 text 的）
        let ai: ChatMessage | null = null;
        let j = i + 1;
        while (j < messages.length && messages[j].role === "ai") {
          ai = messages[j];
          j++;
        }
        turns.push({
          userMsg: m,
          aiMsg: ai,
          steps: turnSteps[stepIdx] ?? [],
          streaming: false,
        });
        stepIdx++;
        i = j;
      } else {
        // 开头就是 ai（如欢迎语）：单独成轮，但不消耗 turnSteps 槽位
        turns.push({
          userMsg: null,
          aiMsg: m,
          steps: [],
          streaming: false,
        });
        i++;
      }
    }

    // 3. 标记正在流式的那一轮（最后一轮、且 streaming=true）
    if (streaming && turns.length > 0) {
      turns[turns.length - 1].streaming = true;
    }

    return turns;
  }, [messages, chain, streaming]);
}
