/**
 * ExecutionBody —— 「思考执行」展开后的内容区（唯一被替换的区域）。
 *
 * 职责：
 *  1. 把过程分组拍平成行（组头仍不渲染，2026-11-04 定版），工具/思考走
 *     ExecutionRow（DSH 行语义），中间输出继续走现有 StepRow.ReplyBody（保持原样）；
 *  2. **固定高度 + 滚动条**：对齐 DSH `ChatGroupSeat.module.css`
 *     `max-height: min(400px, 50vh); overflow-y: auto; scrollbar-gutter: stable`；
 *  3. 执行中自动跟随底部、用户上翻即停（useExecutionScroll）。
 *
 * 外层保留 `.execBody`：既有的「准备上下文」占位样式定义在该类的嵌套规则里，
 * 包一层可让过渡态继续复用现有观感（样式零改动）。
 *
 * 本组件是执行块内部实现，Chat.tsx / ChatHistory.tsx 不感知它的存在。
 */
import { memo, useMemo } from "react";
import chat from "../../../../styles/chat.module.scss";
import type { ProcessGroup, ProcessMember } from "../../projection/processGroups.ts";
import type { ProcessDisplayMode } from "../../../../store/thinkingChainStore";
import StepRow from "../StepRow.tsx";
import ExecutionRow from "./ExecutionRow.tsx";
import { buildRowModel, type ExecutionRowModel } from "./row-model.ts";
import { useExecutionScroll } from "./useExecutionScroll.ts";

interface ExecutionBodyProps {
  readonly groups: readonly ProcessGroup[];
  /** 本轮是否处于「思考 / 工具执行」阶段（决定最后一行是否活跃、是否贴底跟随）。 */
  readonly live: boolean;
  readonly mode: ProcessDisplayMode;
  readonly showPreparing: boolean;
  readonly preparingHint?: string | null;
}

type FlatRow =
  | { readonly kind: "row"; readonly key: string; readonly model: ExecutionRowModel; readonly active: boolean }
  | { readonly kind: "reply"; readonly key: string; readonly member: Extract<ProcessMember, { kind: "reply" }> };

function ExecutionBody({ groups, live, mode, showPreparing, preparingHint }: ExecutionBodyProps) {
  // 行模型在这里一次性算好并缓存引用：流式高频帧只重算最后一组，
  // ExecutionRow(memo) 不会因每帧新建 model 而全量重渲染。
  const rows = useMemo<FlatRow[]>(() => {
    const lastGroup = groups.length - 1;
    const out: FlatRow[] = [];
    groups.forEach((group, gi) => {
      group.members.forEach((member, mi) => {
        const isLast = gi === lastGroup && mi === group.members.length - 1;
        const rowActive = live && isLast;
        if (member.kind === "reply") {
          out.push({ kind: "reply", key: `n:${member.node.key}:reply`, member });
          return;
        }
        out.push({
          kind: "row",
          key: member.kind === "tool" ? `t:${member.tool.key}` : `n:${member.node.key}:thinking`,
          model: buildRowModel(member, rowActive),
          active: rowActive,
        });
      });
    });
    return out;
  }, [groups, live]);

  const { bodyRef, contentRef, edges, events } = useExecutionScroll(true, live);
  const scrollClass = [
    chat.execScroll,
    edges.canScrollUp ? chat.execScrollFadeTop : "",
    edges.canScrollDown ? chat.execScrollFadeBottom : "",
  ].filter(Boolean).join(" ");

  return (
    <div className={chat.execBody}>
      <div ref={bodyRef} className={scrollClass} {...events}>
        <div ref={contentRef} className={chat.execScrollContent}>
          {showPreparing && (
            <div className={`${chat.execPreparing} ${chat.execTitleScan}`}>
              准备上下文…{preparingHint ? ` · ${preparingHint}` : ""}
            </div>
          )}
          {rows.map((row) => {
            if (row.kind === "reply") {
              const node = row.member.node;
              return (
                <StepRow
                  key={row.key}
                  step={{
                    seq: node.seq,
                    at: node.at,
                    kind: "reply",
                    title: "中间输出",
                    detail: node.text || node.reasoning,
                    callId: null,
                  }}
                  active={false}
                  mode={mode}
                />
              );
            }
            return <ExecutionRow key={row.key} model={row.model} mode={mode} active={row.active} />;
          })}
        </div>
      </div>
    </div>
  );
}

export default memo(ExecutionBody);
