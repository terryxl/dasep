/**
 * quoteAsk —— 「引用提问」跨页交接通道（全域数映 → 新建会话）。
 *
 * ## 两个入口共用一条通道
 *  ① **左栏「业务（表单）」叶子**上的 ⟲：把 **`#表单名`** 带进聊天输入框（输入框据此画成
 *     标签、发送时编码成 `<mcp>` 块，与用户自己打 `#` 选表单的产物逐字相同）；
 *  ② **右栏列表勾选后**批量条上的「引用提问」：把**选中行内容**带进输入框上方的引用条
 *     （与消息「引用」同一条 UI，编码/展示见 `components/chat/quoteCodec.ts`）。
 *
 * 两者都是「打开新建会话 + 预置内容」，**不自动发送** —— 与 `store/taskRerun.ts` 同一取舍：
 * 预置只是省去用户复述，提问本身仍由人来写，避免一按按钮就消耗 token / 触发生成。
 *
 * ③ **知识库「添加到任务」**（kind = "attachment"）：把一份知识文档作为**附件引用**
 *    送进输入框 —— 复用 `openChatWithAttachment()`。与 `@` 引用工作区文件同一条
 *    宿主路径通道（`hostPath` 条目不上传、发送时原样写进提示词）。
 *
 * ## 载荷（JSON）：统一信封 + 分支内容 + 扩展位
 * 信封（`source` / `kind` / `ref` / `extra`）**不含标题与数据**；标题与数据按 `kind`
 * 落在 `form` / `data` 分支里。将来要加别的引用类型（引用一份报表 / 一条流程…）只加分支，
 * 信封结构不动；要加的是「同一类引用的附加数据」（选中范围、来源系统名…）则进 `extra`。
 *
 * ```json
 * // ① 左栏表单（kind = "form"）
 * {
 *   "source": "reflect",
 *   "kind": "form",
 *   "ref": { "systemId": "yonyou", "moduleId": "yonyou-gl", "businessId": "yonyou-gl-1" },
 *   "form": { "title": "凭证管理" }
 * }
 *
 * // ② 右栏选中行（kind = "records"）
 * {
 *   "source": "reflect",
 *   "kind": "records",
 *   "ref": { "businessId": "yonyou-gl-1" },
 *   "data": { "title": "凭证管理", "lines": ["1. 凭证号：记-0001；凭证日期：2026-01-05；摘要：采购付款"] }
 * }
 *
 * // 信封预留位（后续要带的附加数据加这里，上面两个分支都不用改）
 * { "source": "…", "kind": "…", "ref": {}, "extra": {} }
 * ```
 *
 * ## 为什么不用路由 / 全局 state 传对象
 * 交接是一次性的（跳页即消费），且**必须先登记再跳转**（聊天页挂载时才取得到）；
 * 用模块级单例 + `useSyncExternalStore` 与 TTL，既不进 URL、也不进任何持久化。
 */

import { useSyncExternalStore } from "react";
// 带 `.ts` 后缀：与 gateConfigStore / themeStore 等同款，顺带让本模块可被 Node 直接冒烟
// （见 .workbuddy/scratch/quote-ask-smoke.mjs —— 纯渲染函数是这条链路里最容易静默写错的部分）。
import { getDefaultLogger, formatViewRef } from '@dasep-ai/common'
// 表单分支落进输入框的文本必须与 `#` 弹层插入的**同形**（含空白的标题走 `#"…"`）：
// 输入框靠这条语法把表单名画成标签，发送时靠它编码成 `<mcp>` 块（见 components/chat/formRef.ts）。
// 这里复用同一个格式化函数，而不是各写一遍 `#${title}` —— 两处语法一旦分叉就只剩一边认得出。
import { getBusinessHost } from "./businessHost.ts";

const log = getDefaultLogger("dasep-ui.quote-ask");

/** 载荷存活时长：超过就没收 —— 避免「很久以后切过去突然冒出一段内容」。 */
const TTL_MS = 60_000;

/** 载荷来源页面。**新增复用该通道的页面时在这里扩展**（顺带补 {@link SOURCE_LABEL}）。 */
export type QuoteAskSource = "reflect" | "knowledge";

/** 来源页面的显示名（引用条抬头 / 日志用）。 */
const SOURCE_LABEL: Record<QuoteAskSource, string> = {
  reflect: "全域数映",
  knowledge: "知识库",
};

/** 引用对象的类别（**四个之一**，与审批被审对象对齐：见 dasep-common `ApprovalSubjectKind`）。 */
export type QuoteAskRefDataKind = "prompt-pack" | "skill" | "connector" | "operation";

/**
 * 引用对象的结构化定位元数据 —— 进 `<quote data="{json}">`（见 components/chat/quoteCodec.ts）。
 *
 * 模型 / 审批归一靠它识别「这是哪个业务系统哪张表单哪些主键」；接云端时与权限目录
 * （`connectorId` / `entity` / 工具名三段）同源，mock 阶段由目录直接查出（见 `ReflectFormView`）。
 */
export interface QuoteAskRefData {
  /** 业务系统（连接器实例）code，如 `yonyou-prod`。 */
  system: string;
  /** 类别（四个之一）：prompt-pack / skill / connector / operation（MCP 操作）。 */
  kind: QuoteAskRefDataKind;
  /** 业务模块 code，如 `gl`（总账）。 */
  module: string;
  /** 表单 code，如 `subject-balance`。 */
  form: string;
  /** 主键 ids（数组），如 `["1001"]`。 */
  ids?: readonly string[];
}

/**
 * 引用对象的定位信息 —— **只有 id 链 + 结构化定位，不含名称**。
 *
 * 名称（表单名）属于「内容」，按契约放在 `form.title` / `data.title` 分支里。
 */
export interface QuoteAskRef {
  /** 业务系统 id（如 `yonyou`）。 */
  systemId?: string;
  /** 业务模块 id（如 `yonyou-gl`）；无模块的系统省略。 */
  moduleId?: string;
  /** 业务（表单）id（如 `yonyou-gl-1`）。 */
  businessId?: string;
  /** 结构化定位元数据（业务系统 code / 类别 / 模块 code / 表单 code / 主键 ids）。 */
  data?: QuoteAskRefData;
}

/** 分支①：左栏「业务（表单）」引用 —— 把 `#表单名` 带进输入框（落成标签）。 */
export interface QuoteAskFormBody {
  /** 表单（业务）名，如「凭证管理」（`#` 前缀由 `quoteAskText` 加，不放在这里）。 */
  title: string;
}

/** 分支②：右栏列表多选引用 —— 选中的数据行进引用条。 */
export interface QuoteAskRecordsBody {
  /** 表单（业务）名，引用条抬头用。 */
  title: string;
  /**
   * 已渲染好的数据行，**一行一条**。
   *
   * 键值在这里就是显示文案（枚举出 label）—— 只有发起侧认识列定义与枚举，
   * 接收侧（聊天页）不该为此认识 schema，所以渲染在发起侧做（见 `ReflectFormView`）。
   */
  lines: readonly string[];
}

/** 分支③：知识库「添加到任务」→ 把一份文档作为附件引用带进输入框。 */
export interface QuoteAskAttachmentBody {
  /** 文件名（含扩展名），输入框附件 chip 展示。 */
  name: string;
  /** 宿主机绝对路径（发送时原样写进提示词 `@路径`；不上传）。 */
  hostPath: string;
}

/** 信封：两个分支共有的部分（不含标题与数据）。 */
export interface QuoteAskEnvelope {
  /** 从哪来。 */
  source: QuoteAskSource;
  /** 引用了谁（id 链 + 结构化定位）。 */
  ref: QuoteAskRef;
  /**
   * 预留扩展位：同一类引用的**附加数据**加这里（如选中范围、来源系统名、页码…）。
   * 加字段不动上面的信封与分支结构。
   */
  extra?: Readonly<Record<string, unknown>>;
}

/** 交接载荷（JSON）= 统一信封 + 按 `kind` 分支的内容。 */
export type QuoteAskPayload = QuoteAskEnvelope &
  (
    | { kind: "form"; form: QuoteAskFormBody }
    | { kind: "records"; data: QuoteAskRecordsBody }
    | { kind: "attachment"; file: QuoteAskAttachmentBody }
  );

/** 挂在通道上的载荷（含发起时刻，惰性判 TTL）。 */
interface PendingQuoteAsk {
  readonly payload: QuoteAskPayload;
  readonly at: number;
}

let pending: PendingQuoteAsk | null = null;
let revision = 0;
const listeners = new Set<() => void>();

function emit(): void {
  revision += 1;
  listeners.forEach((l) => l());
}

/** 惰性过期：读到超时的请求就作废（返回 null）。 */
function live(): PendingQuoteAsk | null {
  if (pending === null) return null;
  if (Date.now() - pending.at > TTL_MS) {
    pending = null;
    return null;
  }
  return pending;
}

/**
 * 登记一次「引用提问」交接（两个入口点用同一函数）。
 *
 * 只管登记 —— 切页由 App 的 `onOpenChat()` 负责（同 taskRerun 的分工）。
 * 后登记的覆盖先登记的：交接是「用户此刻的意图」，不排队。
 */
export function requestQuoteAsk(payload: QuoteAskPayload): void {
  pending = { payload, at: Date.now() };
  log.info("登记引用提问", {
    op: "quote-ask.request",
    where: "store/quoteAsk.ts#requestQuoteAsk",
    fields: {
      source: payload.source,
      kind: payload.kind,
      ref: payload.ref,
      extraKeys: payload.extra ? Object.keys(payload.extra).join(",") : "",
    },
  });
  emit();
}

/** 取走并清空（聊天页取用后调用；重复调用安全）。 */
export function consumeQuoteAsk(): void {
  if (pending === null) return;
  pending = null;
  emit();
}

/** 订阅回调 / 快照取值都在模块级定义：引用稳定，避免每次渲染重订阅。 */
function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
  };
}

function getRevision(): number {
  return revision;
}

/** Hook：订阅当前挂起的引用提问载荷（聊天页用它决定何时预置内容）。 */
export function useQuoteAskRequest(): QuoteAskPayload | null {
  // revision 只作重渲染触发器，真正的值走 live()（含惰性过期判定）。
  useSyncExternalStore(subscribe, getRevision);
  return live()?.payload ?? null;
}

/**
 * 通用「模块 ↔ 聊天输入框互动」入口（一站式）：登记引用载荷 + 跳转到聊天会话。
 *
 * 任何模块（全域数映 / 三方）都能调用它把内容送进聊天输入框，不用各自实现「登记 +
 * 打开会话」：
 * - `sessionId` 明确 → 跳到那个会话；
 * - 省略 → 用宿主记着的当前会话（`currentSessionId`），没有（null / 宿主未实现）→ 新建会话窗口。
 *
 * 只预置、**不自动发送**（省去用户复述，提问仍由人写）。
 */
export function openChatWithQuote(payload: QuoteAskPayload, sessionId?: string): void {
  requestQuoteAsk(payload);
  const rpc = getBusinessHost().rpc;
  const sid = sessionId ?? (typeof rpc.currentSessionId === "function" ? rpc.currentSessionId() : null);
  rpc.openChat(sid ?? undefined);
}

/**
 * 知识库「添加到任务」→ 把一份文档作为**附件引用**带进聊天输入框。
 *
 * 复用「登记载荷 + 打开会话」这条交接通道（kind = "attachment"）：载荷只带
 * `name`（chip 展示）+ `hostPath`（宿主机绝对路径，发送时原样写进提示词）。
 * 接收侧（聊天页）用 `addDraftAttachments` 落成一枚 `hostPath` 附件条目。
 *
 * 只预置、**不自动发送**（同 openChatWithQuote 的取舍）。
 *
 * @param file - 知识文档的附件引用（name + hostPath）。
 * @param sessionId - 明确则跳到该会话；省略用宿主当前会话，无则新建会话窗口。
 */
export function openChatWithAttachment(file: QuoteAskAttachmentBody, sessionId?: string): void {
  requestQuoteAsk({ source: "knowledge", kind: "attachment", ref: {}, file });
  const rpc = getBusinessHost().rpc;
  const sid = sessionId ?? (typeof rpc.currentSessionId === "function" ? rpc.currentSessionId() : null);
  rpc.openChat(sid ?? undefined);
}

// ──────────────────────────────────────────────────────────── 纯渲染（消费侧文本）

/**
 * 载荷 → 消费侧文本（纯函数，可单测）。
 *
 *  - `form`：`#表单名 ` —— **进输入框**，用户接着把问题写在后面。带上 `#` 是**故意的**：
 *    输入框按这条语法把表单名画成标签（`components/chat/formRef.ts` 的 `findFormRefSpans`），
 *    发送时再编码成 `<mcp>` 块 —— 与用户自己打 `#` 选表单**得到完全一样的产物**，
 *    模型侧不必区分「左树引用」和「手打引用」两条来源。名字后留一个空格（同 `pickHash`）：
 *    不留的话用户直接接着敲，token 会被粘成一个新词，标签当场消失。
 *  - `records`：表单名（带行数）+ 逐行内容 —— **进引用条**，随正文一起提交。
 */
export function quoteAskText(payload: QuoteAskPayload): string {
  if (payload.kind === "form") return `${formatViewRef(payload.form.title.trim())} `;
  if (payload.kind === "attachment") return "";
  const head = payload.data.title.trim();
  const lines = payload.data.lines.map((line) => line.trim()).filter((line) => line !== "");
  return [lines.length > 0 ? `${head}（已选 ${lines.length} 行）` : head, ...lines].join("\n");
}

/**
 * 引用条 / 引用卡片的来源抬头，如「全域数映·用友 ERP（生产）·凭证管理」。
 *
 * 中间那段是**三方系统名**（`extra.systemName`）—— 值 = 左树显示名（连接器的
 * `instanceName`），由发起侧在引用那一刻从目录字段取，**不另起名、不硬编码**；
 * 目录数据给什么就写什么（后续接真实系统时名字是动态的）。
 * 同一张「凭证管理」在多个 ERP 里都有，只写「全域数映·凭证管理」看不出数据从哪个系统来。
 * 分隔符与 `#` 表单引用的 `<mcp src>`（`data/reflect.ts#formRefs` 的 `sourceLabel`）
 * **用同一种紧凑写法** —— 两条链路写出去的都是同一个抬头，模型侧不必区分来源。
 * 老载荷没带 `systemName` ⇒ 退回两段式（不补占位，免得出现「全域数映··凭证管理」）。
 *
 * 与 `quoteAskText` 分开：抬头要跟条目一起**显示在有界的一行里**，正文可以不显示。
 * 展示层要「加点呼吸」时自己拆（见 `components/chat/ChatHistory` 的 `quoteHead`），
 * 别把展示口径写进落库文本。
 */
export function quoteAskLabel(payload: QuoteAskPayload): string {
  if (payload.kind === "attachment") return `${SOURCE_LABEL[payload.source]}·${payload.file.name.trim()}`;
  const name = (payload.kind === "form" ? payload.form.title : payload.data.title).trim();
  const rawSystem = payload.extra?.["systemName"];
  const system = typeof rawSystem === "string" ? rawSystem.trim() : "";
  const tail = system === "" ? name : `${system}·${name}`;
  return `${SOURCE_LABEL[payload.source]}·${tail}`;
}
