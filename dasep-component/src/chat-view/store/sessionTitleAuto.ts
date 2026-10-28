/**
 * 「首个提问 → 会话标题」自动命名。
 *
 * 规则（与用户约定）：
 *  - 提问 **< 10 字**：直接拿提问当标题（零成本、零歧义）；
 *  - 提问 **≥ 10 字**：借模型压成 10–15 字的名词短语（host `sessionMeta/autoTitle` 生成并落库）。
 * **只在会话的第一条提问时触发一次，之后再提问一律不触发** —— 这道闸由调用方把关：
 * `useChatSession.ts#submit` 在 `prompt()` **之前**判定 `isFirstQuestion`
 * （本次才创建会话，或「历史已就绪 status === "ready" 且还没有任何消息"），只有它为真才会调到这里
 * （见该处的注释：光看 `messages.length === 0` 会在「打开老会话、消息还没加载完就发送」时误判）。
 * 本模块再做两道保险：同进程 `handled` 去重 + 库里已有标题（用户改过名 / 早先已生成）则不动它。
 *
 * 与「消息摘要」的关系：**共用同一套 LLM 管线**（同一 dasep-meta RPC 通道、host 内同一套
 * `llmService/llmStream/collectText`），但提示词与落库位置不同 ——
 *   摘要 = 一条消息的 3 句要点 → `dasep_message_meta.summary`（按消息，有缓存）；
 *   标题 = 一个会话的名词短语 → `dasep_session_meta.user_title`（按会话，等同手动改名）。
 * 所以是「同一条流水线、两个不同工序」，不是复用同一次调用。
 *
 * 失败一律不抛：标题是锦上添花，绝不能影响聊天主链路（调用方也是 fire-and-forget）。
 */
import { createRpcClient } from "../services/client.ts";
import { errorFields } from "../services/log.ts"
import { getDefaultLogger, stripQuote, stripFormRefs } from '@dasep-ai/common'
import { collapsePromptRefs } from "../components/chat/prompt-ref.model";
import { getModelSelection } from "./modelStore";
import { getSessionListSnapshot, setSessionLocallyTitle } from "./sessionListStore";
import { isPlaceholderTitle } from "./sessionTitle";

const log = getDefaultLogger("dasep-ui.session-title-auto");

/** 短于该字数（按 Unicode 码位算，中文一个字算一个）直接用原提问，不调模型。 */
const DIRECT_MAX_CHARS = 10;
/** 模型不可用时的兜底标题长度上限。 */
const FALLBACK_MAX_CHARS = 15;

/** 已处理过的会话：同一进程内去重（StrictMode 双跑 / 快速重试不重复调模型）。 */
const handled = new Set<string>();

/** 归一化：剥掉引用块（`<quote …>` / `<mcp …>` 分别由 quoteCodec / formRef 生成；
 * 提示词块折叠回 `/名称`）→ 压掉换行与多余空白。 */
function normalizeQuestion(raw: string): string {
  return collapsePromptRefs(stripFormRefs(stripQuote(raw))).replace(/\s+/g, " ").trim();
}

/** 按「字」截断（Unicode 码位，emoji / 代理对安全）。 */
function clampChars(text: string, max: number): string {
  return [...text].slice(0, max).join("");
}

/**
 * 首条提问提交成功后调用：为该会话自动生成并落库标题。
 * 幂等：同会话二次调用直接返回（内存去重 + 库里已有标题则不覆盖）。
 */
export async function autoTitleFromFirstQuestion(sessionId: string, rawQuestion: string): Promise<void> {
  if (!sessionId || handled.has(sessionId)) return;
  const text = normalizeQuestion(rawQuestion);
  if (text === "") return;
  // 已有自定义标题（用户改过名 / 上次已生成）→ 不覆盖，也不再调模型。
  // 占位显示名例外：它只是「没标题」的回退显示值，历史脏数据里可能被误落库，
  // 不能因为它的存在就让这个会话的自动标题永久失效（见 store/sessionTitle.ts#isPlaceholderTitle）。
  const titled = getSessionListSnapshot().metaRows.some(
    (m) =>
      m.session_id === sessionId &&
      typeof m.user_title === "string" &&
      m.user_title.trim() !== "" &&
      !isPlaceholderTitle(sessionId, m.user_title),
  );
  if (titled) return;
  handled.add(sessionId);

  const chars = [...text].length;
  if (chars < DIRECT_MAX_CHARS) {
    // 短提问：直接用提问本身当标题（不调模型）。
    setSessionLocallyTitle(sessionId, text);
    try {
      await createRpcClient().setSessionTitle(sessionId, text);
    } catch (err) {
      log.warn("自动标题落库失败（短提问直接用原提问）", {
        op: "title",
        where: "store/sessionTitleAuto.ts#autoTitleFromFirstQuestion",
        fields: errorFields(err, { sessionId, via: "direct" }),
      });
      return;
    }
    log.debug("自动生成会话标题", {
      op: "title",
      where: "store/sessionTitleAuto.ts#autoTitleFromFirstQuestion",
      fields: { sessionId, via: "direct", chars, titleChars: chars },
    });
    return;
  }

  // 长提问：借模型压成标题。host 侧同一次调用里做「已有标题则跳过」的原子判断并落库，
  // 因此成功路径**不再重复写库**（避免同一次改名写两遍）。
  const rpc = createRpcClient();
  const sel = getModelSelection();
  try {
    if (sel === null) throw new Error("尚未选择模型");
    const r = await rpc.autoSessionTitle(sessionId, text, sel.provider, sel.model);
    // cached = 库里已有标题（host 未调模型也未改写）→ 用返回值回填本地显示即可。
    setSessionLocallyTitle(sessionId, r.title);
    log.debug("自动生成会话标题", {
      op: "title",
      where: "store/sessionTitleAuto.ts#autoTitleFromFirstQuestion",
      fields: { sessionId, via: "model", cached: r.cached, chars, titleChars: [...r.title].length },
    });
  } catch (err) {
    // 模型不可用（未配 key / 未选模型 / 调用失败）→ 兜底：提问前 15 字，聊胜于无。
    const fallback = clampChars(text, FALLBACK_MAX_CHARS);
    log.warn("自动标题：模型生成失败，回退为提问前 15 字", {
      op: "title",
      where: "store/sessionTitleAuto.ts#autoTitleFromFirstQuestion",
      fields: errorFields(err, { sessionId, chars }),
    });
    setSessionLocallyTitle(sessionId, fallback);
    try {
      await rpc.setSessionTitle(sessionId, fallback);
    } catch (err2) {
      log.warn("自动标题落库失败（兜底标题）", {
        op: "title",
        where: "store/sessionTitleAuto.ts#autoTitleFromFirstQuestion",
        fields: errorFields(err2, { sessionId, via: "fallback" }),
      });
    }
  }
}
