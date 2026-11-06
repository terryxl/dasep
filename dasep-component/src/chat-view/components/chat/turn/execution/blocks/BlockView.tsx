/**
 * 展示块分发器 —— 唯一一处把「判别结果」映射到「组件」的地方。
 * 顺序与 DSH `ToolRow.tsx:334-442` 的互斥分支一致，新增块只需在这里加一个 case。
 */
import type { ExecBlockModel } from "./block-model.ts";
import TerminalBlock from "./TerminalBlock.tsx";
import { DiffBlockView, ReadBlockView, CodeBlockView } from "./CodePanels.tsx";
import SearchBlock from "./SearchBlock.tsx";
import {
  WebBlockView, ImageBlockView, DetailsBlockView, AskBlockView, IoBlockView,
} from "./DataBlocks.tsx";

export default function BlockView({ model }: { model: ExecBlockModel }) {
  switch (model.kind) {
    case "ask": return <AskBlockView model={model} />;
    case "terminal": return <TerminalBlock model={model} />;
    case "diff": return <DiffBlockView model={model} />;
    case "read": return <ReadBlockView model={model} />;
    case "image": return <ImageBlockView model={model} />;
    case "search": return <SearchBlock model={model} />;
    case "web": return <WebBlockView model={model} />;
    case "details": return <DetailsBlockView model={model} />;
    case "code": return <CodeBlockView model={model} />;
    case "io": return <IoBlockView model={model} />;
  }
}
