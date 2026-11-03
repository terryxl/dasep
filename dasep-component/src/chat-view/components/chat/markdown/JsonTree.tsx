import { memo } from "react";
import { useState } from "react";
import md from "./markdown.module.scss";
import { getDefaultLogger } from '@dasep-ai/common'

const log = getDefaultLogger("dasep-ui.markdown-json")

/** 标量 JSON 值着色。 */
function Scalar({ value }: { value: unknown }) {
  const cls =
    value === null ? md.jsonNull
      : typeof value === "string" ? md.jsonString
        : typeof value === "number" ? md.jsonNumber
          : typeof value === "boolean" ? md.jsonBool
            : md.jsonNull;
  return <span className={cls}>{JSON.stringify(value)}</span>;
}

const MAX_DEPTH = 6;

/** 一个 JSON 节点：对象/数组可折叠，标量着色。 */
function JsonValue({ value, depth, open }: { value: unknown; depth: number; open: boolean }) {
  const [expanded, setExpanded] = useState(open);
  const isObj = value !== null && typeof value === "object" && !Array.isArray(value);
  const isArr = Array.isArray(value);
  if (!isObj && !isArr) return <Scalar value={value} />;
  const entries: [string, unknown][] = isArr
    ? (value as unknown[]).map((v, i) => [String(i), v])
    : Object.entries(value as Record<string, unknown>);
  const shown = expanded && depth < MAX_DEPTH;
  const summary = isArr ? `Array(${entries.length})` : `Object(${entries.length})`;
  return (
    <span className={md.jsonNode}>
      <button
        type="button"
        className={md.jsonToggle}
        title={expanded ? "折叠" : "展开"}
        onClick={() => setExpanded((e) => !e)}
      >
        {expanded ? "▾" : "▸"}
      </button>
      <span className={md.jsonType}>{summary}</span>
      {shown && (
        <span className={md.jsonChildren}>
          {entries.map(([k, v]) => (
            <span key={k} className={md.jsonRow}>
              <span className={md.jsonKey}>{JSON.stringify(k)}</span>
              <span className={md.jsonColon}>: </span>
              <JsonValue value={v} depth={depth + 1} open={open} />
            </span>
          ))}
        </span>
      )}
    </span>
  );
}

/** 可折叠 JSON 树：把 ````json 代码块的可解析内容渲染为树。 */
function JsonTree({ value }: { value: unknown }) {
  return (
    <div className={md.jsonTree}>
      <JsonValue value={value} depth={0} open />
    </div>
  );
}

/** 尝试解析 JSON；成功返回解析值，失败返回 null。 */
export function tryParseJson(text: string): unknown | null {
  const t = text.trim();
  if (!t) return null;
  try {
    return JSON.parse(t);
  } catch (err) {
    log.debug("JSON 解析失败，回退纯文本", { op: "parse", where: "chat/markdown/JsonTree.tsx#tryParseJson", fields: { error: err instanceof Error ? err.message : String(err), len: t.length } });
    return null;
  }
}


const JsonTreeMemo = memo(JsonTree);
export { JsonTreeMemo as JsonTree };