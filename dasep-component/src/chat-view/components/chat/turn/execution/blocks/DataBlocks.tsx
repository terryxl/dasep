/**
 * 数据类展示块 —— 对齐 DSH 的 WebBlock / ImageCard / ToolDetails / AskQuestionCard / ioCard。
 *
 *  - WebBlock（`ui-primitives/src/WebBlock.tsx`）：search = answer + 有序来源列表
 *    （标题/域名 + snippet + 链接），fetch = URL + HTTP 状态 + 正文；只认 http(s) 链接。
 *  - ImageCard（`models/image-card-model.ts`）：画廊 + 路径 + 尺寸 + 字节数 + extraText。
 *    ⚠️ dasep 投影层 `textOfContent` 只保留 `type==='text'` 块，image 块被丢弃；
 *    这里能从结果文本里认出 data:/http(s) 图就渲染缩略图，否则给元信息卡 + 分屏打开入口，
 *    不伪造图片。
 *  - ToolDetails（`components/ToolDetails.tsx`）：`<dl>` 字段列表 + todo checklist。
 *  - AskQuestionCard（`components/AskQuestionCard.tsx`）：未回答 = verdict + 问题列表，
 *    已回答 = 问/答 `<dl>`。
 *  - ioCard（`ToolRow.tsx:420`）：输入 / 输出两段 + 分隔线。
 */
import chat from "../../../../../styles/chat.module.scss";
import { ICONS } from "@dasep-ai/component";
import { MarkdownText } from "../../../markdown/MarkdownText";
import type {
  WebBlockModel, ImageBlockModel, DetailsBlockModel, AskBlockModel, IoBlockModel,
} from "./block-model.ts";
import { BlockHead, BlockNote, IoCard, CopyButton } from "./parts.tsx";

function safeUrl(url: string): string | null {
  return /^https?:\/\//i.test(url) ? url : null;
}

export function WebBlockView({ model }: { model: WebBlockModel }) {
  const href = model.url !== null ? safeUrl(model.url) : null;
  return (
    <div className={chat.execBlk}>
      <BlockHead copy={model.body} extra={<span className={chat.execBlkCount}>{model.mode === "fetch" ? "网页获取" : "网页搜索"}</span>} />
      {href !== null && (
        <div className={chat.execBlkWebUrl}>
          <a href={href} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}>
            {ICONS["link"]}
            {model.url}
          </a>
          {model.status !== null && <span className={chat.execBlkStatus}>HTTP {model.status}</span>}
        </div>
      )}
      {model.answer !== null && model.answer !== "" && (
        <div className={chat.execBlkWebAnswer}><MarkdownText text={model.answer} /></div>
      )}
      {model.sources.length > 0 && (
        <ol className={chat.execBlkSources}>
          {model.sources.map((s, i) => {
            const u = safeUrl(s.url);
            return (
              <li key={`${s.url}:${i}`} className={chat.execBlkSource}>
                {u !== null
                  ? <a href={u} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}>{s.title}</a>
                  : <span>{s.title}</span>}
                {s.snippet !== "" && <div className={chat.execBlkSnippet}>{s.snippet}</div>}
              </li>
            );
          })}
        </ol>
      )}
      {model.body !== "" && model.sources.length === 0 && (
        <div className={chat.execBlkWebBody}><MarkdownText text={model.body} /></div>
      )}
      {model.truncated && <BlockNote>结果已截断</BlockNote>}
    </div>
  );
}

export function ImageBlockView({ model }: { model: ImageBlockModel }) {
  const size = model.width !== null && model.height !== null ? `${model.width} × ${model.height}` : null;
  const bytes = model.bytes !== null ? `${Math.max(1, Math.ceil(model.bytes / 1024))}KB` : null;
  return (
    <div className={chat.execBlk}>
      <BlockHead path={model.path} copy={model.path ?? ""} extra={<span className={chat.execBlkCount}>图片</span>} />
      {model.src !== null ? (
        <img className={chat.execBlkImageThumb} src={model.src} alt={model.path ?? "工具返回的图片"} />
      ) : (
        <div className={chat.execBlkImagePlaceholder}>
          <span>{ICONS["paperclip"]}</span>
          图片内容
        </div>
      )}
      {(size !== null || bytes !== null) && (
        <div className={chat.execBlkImageMeta}>{[size, bytes].filter(Boolean).join(" · ")}</div>
      )}
      {model.note !== "" && <BlockNote>{model.note}</BlockNote>}
    </div>
  );
}

export function DetailsBlockView({ model }: { model: DetailsBlockModel }) {
  return (
    <div className={chat.execBlk}>
      {model.title !== null && <div className={chat.execBlkTitle}>{model.title}</div>}
      {model.todos.length > 0 && (
        <ul className={chat.execBlkTodos}>
          {model.todos.map((t, i) => (
            <li key={`${t.content}:${i}`} className={chat.execBlkTodo} data-status={t.status}>
              <span className={chat.execBlkTodoMark}>
                {t.status === "done" ? ICONS["check"] : t.status === "active" ? ICONS["activity"] : ICONS["x"]}
              </span>
              {t.content}
            </li>
          ))}
        </ul>
      )}
      {model.fields.length > 0 && (
        <dl className={chat.execBlkFields}>
          {model.fields.map((f, i) => (
            <div className={chat.execBlkField} key={`${f.label}:${i}`}>
              <dt>{f.label}</dt>
              <dd>{f.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {model.note !== null && <pre className={chat.execBlkNoteText}>{model.note}</pre>}
      {model.todos.length === 0 && model.fields.length === 0 && model.note === null && (
        <BlockNote>（无详情）</BlockNote>
      )}
    </div>
  );
}

export function AskBlockView({ model }: { model: AskBlockModel }) {
  return (
    <div className={chat.execBlkAsk}>
      <div className={chat.execBlkVerdict}>{model.verdict}</div>
      {model.answered ? (
        <dl className={chat.execBlkAskList}>
          {model.questions.map((q) => (
            <div className={chat.execBlkAskItem} key={q.id}>
              <dt>{q.question}</dt>
              <dd className={q.answer === null ? chat.execBlkAskSkipped : undefined}>
                {q.answer ?? "（已跳过）"}
              </dd>
            </div>
          ))}
        </dl>
      ) : (
        <ul className={chat.execBlkAskList}>
          {model.questions.map((q) => (
            <li className={chat.execBlkAskItem} key={q.id}>
              <div>{q.question}</div>
              {q.options.length > 0 && (
                <div className={chat.execBlkAskOptions}>
                  {q.options.map((o, i) => <span className={chat.execBlkAskOption} key={`${o}:${i}`}>{o}</span>)}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function IoBlockView({ model }: { model: IoBlockModel }) {
  const all = [model.input, model.output].filter(Boolean).join("\n\n");
  return (
    <div className={chat.execBlk}>
      <div className={chat.execBlkIoCopy}><CopyButton text={all} /></div>
      <IoCard
        input={model.input}
        output={model.output}
        inputLabel={model.inputLabel}
        outputLabel={model.outputLabel}
        error={model.error}
      />
    </div>
  );
}
