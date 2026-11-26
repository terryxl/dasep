import { useEffect, useState } from "react";
import { Overlay, ICONS, MultiSelectDropdown } from '@dasep-ai/component'
import {
  CAPABILITY_META,
  type ModelCapability,
  type ModelKind,
} from "./modelCatalog";
import { ROUTE_PATTERN, apiKeyFailure, deriveKeyRef, friendlyModelError } from "@dasep-ai/component/src/chat-view/services/modelProfile.ts";
import type { LlmDiscoveredModel } from "@dasep-ai/component/src/chat-view/services/types.ts";
import styles from "../../styles/add-model-dialog.module.scss";
import { errorFields } from "@dasep-ai/component/src/chat-view/services/log.ts"
import { getDefaultLogger } from "@dasep-ai/common"

const log = getDefaultLogger("dasep-ui.add-model-dialog");

/**
 * 编辑既有模型时 Key 输入框的**掩码占位**：DSH 的明文 Key 只进凭证库（前端从不回读），
 * 这里用一个固定掩码让用户明确看到「该模型已配置 Key」，而不是一个空输入框。
 * 提交 / 测试时掩码值按「留空 = 不修改已存 Key」处理。
 */
const KEY_MASK = "••••••••";

/**
 * AddModelDialog —— 「添加自定义模型」弹窗（模型与智能页顶栏动作触发）。
 *
 * 底层复用公共 `Overlay`（叠在设置弹窗之上，故 zIndex=1000）；
 * 支持：类型（云端第三方 / 本地）→ 服务商 → 模型名 / 接口地址 / API Key，
 * 并提供「测试连接」（走宿主的 `llm/discoverModels`，真发一次 `GET <地址>/models`）。
 * API Key 云端 / 本地都显示、都可留空，填了就存进凭证库。Esc 用捕获阶段拦截，
 * 避免连带关闭设置弹窗。
 */

interface ProviderOption {
  id: string;
  name: string;
  color: string;
  initial: string;
  endpoint: string;
  /** 主模型候选清单（非空 → 输入框可选可填，下拉展示候选）。 */
  models: string[];
  /** Embedding 候选清单（选能力类型为 Embedding 时展示）。 */
  embeddingModels?: string[];
  /** Rerank 候选清单（选能力类型为 Rerank 时展示）。 */
  rerankModels?: string[];
  /**
   * 该供应商**是否必须**配 Key。
   *
   * 只决定文案（提示语气与占位符），**不再决定输入框显不显示** —— 云端与本地一律显示，
   * 两边都是「可留空」：云端留空 = 不改动已存的 Key / 走服务商自带认证；本地留空 =
   * 不带认证直接探测（Ollama / LM Studio 这类多半不看 Key）。用户填了 Key 就照云端那套
   * 存进凭证库（`credentials/set`，引用名由 route 派生，见 {@link deriveKeyRef}）。
   */
  needsKey: boolean;
}

/**
 * 注意：各厂商的模型 ID 变动频繁（含地区/快照差异），以下仅为常见清单，
 * 最后一项目 `自定义…` 允许手动填写。
 */
const CLOUD_PROVIDERS: ProviderOption[] = [
  { id: "deepseek", name: "DeepSeek", color: "#4d6bfe", initial: "D", endpoint: "https://api.deepseek.com/v1", models: ["deepseek-v4-pro", "deepseek-flash", "deepseek-chat", "deepseek-reasoner", "deepseek-v3.2", "deepseek-v3.1", "deepseek-r1"], needsKey: true },
  { id: "zhipu", name: "智谱 AI", color: "#3b5bdb", initial: "智", endpoint: "https://open.bigmodel.cn/api/paas/v4", models: ["glm-4.7", "glm-4.7-flash", "glm-4.6", "glm-4.5", "glm-4.5-air", "glm-4-plus", "glm-4-air", "glm-4-flash", "glm-4-long", "glm-z1-air", "glm-4v-plus"], embeddingModels: ["embedding-3", "embedding-2"], rerankModels: ["rerank"], needsKey: true },
  { id: "moonshot", name: "月之暗面 Kimi", color: "#7c5cff", initial: "K", endpoint: "https://api.moonshot.cn/v1", models: ["kimi-k3", "kimi-k2.7-code", "kimi-k2.7-code-highspeed", "kimi-k2.6", "kimi-k2.5", "kimi-k2-thinking", "kimi-k2-turbo-preview", "kimi-latest", "moonshot-v1-8k", "moonshot-v1-32k", "moonshot-v1-128k"], needsKey: true },
  { id: "qwen", name: "通义千问", color: "#6b4eff", initial: "通", endpoint: "https://dashscope.aliyuncs.com/compatible-mode/v1", models: ["qwen3.8-max", "qwen3-max", "qwen-max", "qwen-plus", "qwen-flash", "qwen-turbo", "qwen3-coder-plus", "qwen3-coder-flash", "qwen3-vl-plus", "qwen-vl-max", "qwq-32b"], embeddingModels: ["text-embedding-v3", "text-embedding-v2", "text-embedding-v1"], rerankModels: ["text-rerank-v3", "text-rerank-v2"], needsKey: true },
  { id: "siliconflow", name: "硅基流动", color: "#4f46e5", initial: "硅", endpoint: "https://api.siliconflow.cn/v1", models: ["deepseek-ai/DeepSeek-V4-Pro", "deepseek-ai/DeepSeek-V3", "deepseek-ai/DeepSeek-R1", "Qwen/Qwen3-235B-A22B", "Qwen/Qwen3-Coder-480B-A35B-Instruct", "Qwen/Qwen2.5-72B-Instruct", "zai-org/GLM-4.6", "moonshotai/Kimi-K2-Instruct", "meta-llama/Llama-3.3-70B-Instruct"], embeddingModels: ["BAAI/bge-m3", "BAAI/bge-large-zh-v1.5", "netease-youdao/bce-embedding-base_v1", "BAAI/bge-small-zh-v1.5"], rerankModels: ["BAAI/bge-reranker-v2-m3", "BAAI/bge-reranker-base", "BAAI/bge-reranker-v2-gemma"], needsKey: true },
  { id: "doubao", name: "火山方舟", color: "#2f6bff", initial: "火", endpoint: "https://ark.cn-beijing.volces.com/api/v3", models: ["doubao-seed-2-1-pro-260628", "doubao-seed-1-6", "doubao-seed-1-6-flash", "doubao-seed-code", "doubao-pro-32k", "doubao-lite-32k", "deepseek-v3.2", "kimi-k2.5", "glm-4.7"], embeddingModels: ["doubao-embedding-large", "doubao-embedding-text-240715"], rerankModels: ["doubao-rerank-1.6"], needsKey: true },
  { id: "openai", name: "OpenAI", color: "#10a37f", initial: "O", endpoint: "https://api.openai.com/v1", models: ["gpt-5.4", "gpt-5.4-mini", "gpt-5.4-nano", "gpt-5", "gpt-5-mini", "gpt-5-nano", "gpt-4.1", "gpt-4.1-mini", "gpt-4o", "gpt-4o-mini", "o3", "o4-mini"], embeddingModels: ["text-embedding-3-large", "text-embedding-3-small", "text-embedding-ada-002"], needsKey: true },
  { id: "anthropic", name: "Anthropic", color: "#d97757", initial: "A", endpoint: "https://api.anthropic.com/v1", models: ["claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5", "claude-opus-4-5", "claude-sonnet-4-5", "claude-opus-4-1", "claude-sonnet-4-0", "claude-3-7-sonnet", "claude-3-5-haiku"], needsKey: true },
  { id: "custom-cloud", name: "自定义", color: "#6d7bff", initial: "C", endpoint: "", models: [], needsKey: true },
];

const LOCAL_PROVIDERS: ProviderOption[] = [
  { id: "ollama", name: "Ollama", color: "#0ea5e9", initial: "OL", endpoint: "http://localhost:11434/v1", models: [], embeddingModels: ["nomic-embed-text", "mxbai-embed-large", "all-minilm"], rerankModels: ["bge-reranker-v2-m3"], needsKey: false },
  { id: "lmstudio", name: "LM Studio", color: "#a78bfa", initial: "LM", endpoint: "http://localhost:1234/v1", models: [], embeddingModels: ["nomic-embed-text"], rerankModels: ["bge-reranker-v2-m3"], needsKey: false },
  { id: "vllm", name: "vLLM", color: "#22d3ee", initial: "V", endpoint: "http://localhost:8000/v1", models: [], needsKey: false },
  { id: "custom-local", name: "自定义", color: "#6d7bff", initial: "C", endpoint: "", models: [], needsKey: false },
];

export interface CustomModelDraft {
  /**
   * route id —— 就是写进 `llm-pi-ai.providers` 的那个键，也是派生根凭证引用名
   * （`<ROUTE>_API_KEY`）的词干。所以它必须满足 DSH 的 `ROUTE_PATTERN`。
   */
  providerId: string;
  providerName: string;
  initial: string;
  color: string;
  kind: ModelKind;
  endpoint: string;
  modelName: string;
  /** 能力类型：主模型 / Embedding / Rerank。 */
  cap: ModelCapability;
  /**
   * 用户这次输入的 API Key 明文。**只在输入框非空时才有值**：
   * 留空表示「不修改已保存的 Key」（编辑时）或「不配 Key、走 provider 自带认证链」（新建）。
   * 落库走 DSH 的 `credentials/set`，引用名由 route 派生；这里从不回读明文。
   */
  apiKey?: string;
  /**
   * 能力字段 —— **「添加模型时保存，用的时候直接读」的那一份**。
   *
   * 铁律（用户口径）：**读不到配置就是不支持，一个都不编**。
   * 只有探测真的读到、或用户显式声明过的字段才会有值；没有值就**不写进档案**，
   * 于是目录里也就没有对应能力 → 请求侧自然不会带上模型不认的 reasoningEffort
   * （vendor 对「传了不支持的 effort」是硬抛 UNSUPPORTED_REASONING_EFFORT，整轮失败）。
   */
  /** 上下文窗口（token）；`undefined` = 没读到 → 不写。 */
  contextWindow?: number;
  /** 最大输出 token；`undefined` = 没读到 → 不写。 */
  maxTokens?: number;
  /** 接受的输入模态（`text` / `image`）；`undefined` = 没读到 → 不写。 */
  input?: string[];
  /**
   * 支持的推理档位：档位名 → 线上 wire 值。`false` = 明确不支持；
   * `undefined` = 没读到 → **按不支持**处理，不写。
   */
  reasoningEfforts?: false | Record<string, string>;
  /**
   * route 级默认推理档位（目录里 `reasoning.defaultEffort` 的来源）。
   * ⚠️ 只有在 `reasoningEfforts` 非空时它才是合法值，否则一律不下发。
   */
  reasoning?: string;
}

/** 一次「测试连接」的结果（由调用方接 DSH 的模型发现能力）。 */
export interface TestOutcome {
  ok: boolean;
  /** 失败原因（被拒时的宿主诊断）。 */
  message?: string;
  /** 成功时端点自报的模型数。 */
  count?: number;
  /**
   * 成功时端点自报的**模型清单**（顺序即端点给出的顺序）。
   *
   * 与 `count` 同源、不重复用途：`count` 只做文案，本字段供弹窗把读到的清单
   * **并入模型下拉框**（见 {@link AddModelDialog} 的 `discovered`）。
   * 允许为空数组 —— 端点可用但没报出任何模型。
   *
   * ⚠️ 传的是**完整条目**（`LlmDiscoveredModel`，含 `contextWindow` / `maxTokens` /
   * `inputModalities`），不是 id 字符串数组 —— 能力字段要在这里一路带到保存，
   * 「添加模型时保存、用时直接读」才有源可存。**读不到就是没有，不编默认值。**
   */
  models?: readonly LlmDiscoveredModel[];
}

/**
 * 从探测结果里取某模型的能力字段 —— **读不到就是空对象**（= 不写、= 不支持）。
 *
 * 只带探测**真的报出来**的三项：`contextWindow` / `maxTokens` / `inputModalities`
 * （字段名对齐 pi-ai 档案的 `input`）。
 *
 * ⚠️ `reasoningEfforts` **永远不从探测里带**：vendor `LlmDiscoveredModel` 压根没有
 * 这个字段（OpenAI 的 `/models` 不报推理能力），拿不到支持证据就是**不支持** ——
 * 这正是用户口径「没有获取到支持，就认为不支持」，绝不拿 `defaultEffort` 兜底。
 */
function capabilityFromDiscovered(
  discovered: readonly LlmDiscoveredModel[],
  modelId: string,
): Pick<CustomModelDraft, "contextWindow" | "maxTokens" | "input"> {
  const hit = discovered.find((m) => m.id === modelId);
  if (hit === undefined) return {};
  return {
    ...(hit.contextWindow === undefined ? {} : { contextWindow: hit.contextWindow }),
    ...(hit.maxTokens === undefined ? {} : { maxTokens: hit.maxTokens }),
    ...(hit.inputModalities === undefined ? {} : { input: [...hit.inputModalities] }),
  };
}

type TestState = "idle" | "testing" | "ok" | "error";

export default function AddModelDialog({
  onClose,
  onSubmit,
  onTest,
  initial,
  initialModels,
  catalogRoutes = [],
  keyConfigured = false,
}: {
  onClose: () => void;
  onSubmit: (drafts: CustomModelDraft[]) => Promise<void> | void;
  /** 测试连接：交由调用方走 DSH 的 `llm/discoverModels`（宿主侧发起，不受同源限制）。 */
  onTest?: (draft: CustomModelDraft) => Promise<TestOutcome>;
  /** 传入则为「编辑」模式：预填该模型的配置。 */
  initial?: CustomModelDraft;
  /**
   * 编辑的是一条**路由**（服务商）而不是单个模型：把这些模型全部预勾上。
   * 弹窗里勾选 / 取消勾选 = 这条路由最终保存的模型清单（取消掉的就从清单里移除）。
   */
  initialModels?: readonly string[];
  /** pi-ai 目录里已有的 route id：是目录路由就不必写端点，也不必自报协议。 */
  catalogRoutes?: readonly string[];
  /** 编辑既有模型且其引用已配好 Key —— 用于把 Key 输入框的占位换成「留空则不修改」。 */
  keyConfigured?: boolean;
}) {
  const initKind = initial?.kind ?? "cloud";
  const initOptions = initKind === "cloud" ? CLOUD_PROVIDERS : LOCAL_PROVIDERS;
  const builtinIds = new Set(initOptions.map((o) => o.id));
  // 编辑回填：主模型（cap==='llm'）的 providerId 就是真实 route。只要 route 不在内置清单的
  // id 集合里 → 一定是用户自定义路由，**直接走自定义分支并保留原 route**，不再用展示名去撞
  // 内置清单 —— 否则用户用「自定义」服务商建的路由（displayName 被存成「自定义」）会在编辑时
  // 按展示名误配到内置的「自定义」卡片，路由标识被清空（此前的 bug）。
  // Embedding / Rerank 的 providerId 是分组展示名（openEdit 对 `dasep:` 分组给 name），
  // 仍按原来的「先 id 后 name」回填到内置供应商。
  const customById =
    initial !== undefined &&
    initial.cap === "llm" &&
    !initial.providerId.startsWith("dasep:") &&
    !builtinIds.has(initial.providerId);
  const initOption = customById
    ? undefined
    : initOptions.find((o) => o.id === initial?.providerId) ??
      initOptions.find((o) => o.name === initial?.providerName);
  const initProviderId = initial === undefined
    ? initOptions[0].id
    : customById
      ? initOptions[initOptions.length - 1].id
      : initOption?.id ?? initOptions[initOptions.length - 1].id;
  const [kind, setKind] = useState<ModelKind>(initKind);
  const options = kind === "cloud" ? CLOUD_PROVIDERS : LOCAL_PROVIDERS;
  const [providerId, setProviderId] = useState(initProviderId);
  const provider = options.find((o) => o.id === providerId) ?? options[0];
  /**
   * 自定义供应商的 route id（如 `acme-gateway`）。内置清单里的 id 由我们定死，
   * 自定义时由用户取 —— 原生页的创建卡片也是这么做的（route id 是**被选**出来的，
   * 在它被命名之前那个 settings 地址根本不存在）。
   */
  const [customRoute, setCustomRoute] = useState(
    customById ? (initial?.providerId ?? "") : "",
  );
  const isCustom = providerId.startsWith("custom-");
  const routeId = isCustom ? customRoute.trim() : providerId;
  const routeInvalid = routeId.length > 0 && !ROUTE_PATTERN.test(routeId);
  const isCatalogRoute = catalogRoutes.includes(routeId);
  const [modelName, setModelName] = useState(initial?.modelName ?? "");
  const [endpoint, setEndpoint] = useState(initial?.endpoint ?? (isCatalogRoute ? "" : provider.endpoint));
  /**
   * 用户是否动过端点输入框。
   *
   * 目录路由的端点由 DSH 目录自己供 —— 预填出来的值只是**提示**，不是用户的选择，写进
   * `providers.<route>.baseURL` 会覆盖目录端点。所以只有用户真的改过才把它当作配置写下去
   * （原生 ProviderEditor 同样只在字段被编辑时发 op，未动的字段沿用继承值）。
   */
  const [endpointTouched, setEndpointTouched] = useState(false);
  const [cap, setCap] = useState<ModelCapability>(initial?.cap ?? "llm");
  const [apiKey, setApiKey] = useState(
    initial !== undefined && keyConfigured ? KEY_MASK : "",
  );
  const [test, setTest] = useState<TestState>("idle");
  const [testNote, setTestNote] = useState<string>("");
  /**
   * 「测试连接」从端点**实际读到**的模型 id 清单。
   *
   * 与内置的 `provider.models` 是两回事：内置清单是**静态候选**（随包发布，会过时），
   * 这里是**该端点当场自报的真相**。展示时并入候选并**排在最上面** —— 用户刚测通的
   * 那几个才是他要选的，不该被几十条可能不存在于该端点的内置条目压在下面。
   * 换服务商 / 换类型 / 换端点会清空（那份清单只对当时的端点成立）。
   */
  /**
   * 存**完整条目**（含能力字段），不是只存 id —— 保存时要从这里把
   * `contextWindow` / `maxTokens` / `inputModalities` 写进档案。
   */
  const [discovered, setDiscovered] = useState<readonly LlmDiscoveredModel[]>([]);
  /**
   * 多选结果：选中的模型集合（**唯一的提交来源**）。
   *
   * 编辑模式预勾的是**这条路由已有的全部模型**（`initialModels`），但它们和别的项一样
   * **可以取消** —— 取消即从这条路由的清单里移除；一个都不勾则无法保存（而不是偷偷留一条）。
   */
  const [picked, setPicked] = useState<string[]>(() => {
    if (initialModels !== undefined && initialModels.length > 0) return [...initialModels];
    return initial?.modelName === undefined ? [] : [initial.modelName];
  });
  /** 提交中：批量落库要发 N 次写，禁止重复点击。 */
  const [submitting, setSubmitting] = useState(false);
  /** 提交失败原因（留在弹窗里显示，调用方成功才关窗）。 */
  const [submitError, setSubmitError] = useState("");
  const [showKey, setShowKey] = useState(false);

  // Esc 关闭：捕获阶段拦截，避免同页的设置弹窗也一起关掉
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  // 候选下拉已改由共享组件 MultiSelectDropdown 自带（它内部用 useAnchoredPopup 抗裁切），
     // 这里不再自绘 Portal 菜单。

  // 候选下拉已改由共享组件 MultiSelectDropdown 自带（它内部用 useAnchoredPopup 抗裁切），
     // 这里不再自绘 Portal 菜单。

  const switchKind = (next: ModelKind) => {
    if (next === kind) return;
    const opts = next === "cloud" ? CLOUD_PROVIDERS : LOCAL_PROVIDERS;
    setKind(next);
    setProviderId(opts[0].id);
    setCustomRoute("");
    setModelName("");
    setEndpoint(opts[0].endpoint);
    setEndpointTouched(false);
    setApiKey("");
    setTest("idle");
    setTestNote("");
    setDiscovered([]);
    setPicked([]);
  };

  const pickProvider = (o: ProviderOption) => {
    setProviderId(o.id);
    setModelName("");
    setEndpoint(o.endpoint);
    setEndpointTouched(false);
    // 切换服务商清空 Key 输入框：掩码是「上一个已配 Key 的服务商」的提示，
    // 不清空会残留到新服务商；留空 = 新服务商不配 Key / 不覆盖。
    setApiKey("");
    setShowKey(false);
    setTest("idle");
    setTestNote("");
    // 上一家的模型清单对这家不成立（端点是另一个）。
    setDiscovered([]);
    setPicked([]);
  };

  const pickCap = (next: ModelCapability) => {
    if (next === cap) return;
    setCap(next);
    setModelName("");
    setTest("idle");
    setTestNote("");
    // 主模型 / Embedding / Rerank 是三套不同的端点能力，清单不可混用。
    setDiscovered([]);
    setPicked([]);
  };

  // 已知清单 → 可下拉选择；同时输入框仍可自由填写（可选可填）。
  // 候选按能力类型过滤：主模型 → models，Embedding → embeddingModels，Rerank → rerankModels。
  const builtinCandidates =
    cap === "embedding"
      ? (provider.embeddingModels ?? [])
      : cap === "rerank"
        ? (provider.rerankModels ?? [])
        : provider.models;
  /**
   * 候选池 = **实测读到的** ∪ 内置静态清单，且实测的排在**最前面**。
   *
   * 顺序即优先级：刚测通的端点是当下最可信的来源；内置清单只作兜底（它随包发布、可能过时，
   * 也可能压根不属于这个端点 —— 例如「自定义」服务商的内置清单本就是空的）。
   * 实测清单内部保持端点给出的原始顺序（供应商多半按推荐度排），不去排序。
   */
  const candidates = (() => {
    if (discovered.length === 0) return builtinCandidates;
    const seen = new Set(discovered.map((m) => m.id));
    return [...discovered.map((m) => m.id), ...builtinCandidates.filter((m) => !seen.has(m))];
  })();
  /**
   * 名称分隔符：逗号 / 分号 / 换行。**不按空格拆** —— 有些模型 id 自带空格（`gpt-4o mini`）。
   * 一个输入框就能填多个模型名，不必非得先测试连接再勾选。
   */
  const NAME_SEP = /[,，;；\n]+/;
  const parseNames = (text: string): string[] =>
    text
      .split(NAME_SEP)
      .map((s) => s.trim())
      .filter((s) => s !== "");
  /**
   * 多选下拉的选项（复用 dasep-component 的 `MultiSelectDropdown`，与数字员工创建页的
   * Skill 多选同一组件）：实测清单在前、内置静态清单兜底。
   * 说明行写端点报出的上下文/输出长度 —— 勾选时就能看出差异，不必再去点「测试」。
   */
  const modelOptions = [
    ...discovered.map((m) => {
      const parts = [
        m.contextWindow === undefined ? "" : `上下文 ${String(m.contextWindow)}`,
        m.maxTokens === undefined ? "" : `输出 ${String(m.maxTokens)}`,
      ].filter((s) => s !== "");
      return {
        value: m.id,
        description: parts.length === 0 ? undefined : parts.join(" · "),
      };
    }),
    ...candidates
      .filter((m) => !discovered.some((d) => d.id === m))
      .map((m) => ({ value: m })),
  ];

  /** 内置候选里、不在实测清单中的数量（只用于说明「清单为什么这么长」）。 */
  const builtinCount = candidates.filter((m) => !discovered.some((d) => d.id === m)).length;

  /** 当前表单对应的草稿（测试与提交共用一份，避免两处拼装走样）。 */
  const buildDraft = (modelId: string = modelName.trim()): CustomModelDraft => ({
    providerId: routeId,
    providerName: provider.name,
    initial: provider.initial,
    color: provider.color,
    kind,
    // 目录路由未被动过的端点不写（让目录自己供）；动过或非目录路由才作为配置写下去。
    // 「自定义」路由除外：listConfigurableProviders 返回的是「目录路由 + 用户已声明的路由」，
    // 用户自建路由保存后也会出现在 catalogRoutes 里，但 pi-ai 目录并**不**供它的端点 ——
    // 那份端点从头到尾都是用户自己的数据，丢掉它会让「测试连接」拿不到 baseURL（实测：
    // 编辑既有自定义模型 → 直接点测试 → vendor 抛 "pi-ai ships no catalog … set a baseURL"）。
    // 编辑态回填的正是存储值，原样写回经 pathOps 比对等值跳过，不会产生多余 op。
    endpoint: isCatalogRoute && !isCustom && !endpointTouched ? "" : endpoint.trim(),
    modelName: modelId,
    cap,
    // 只有真的输入了 Key 才带上；留空或掩码占位 = 不改动已存的（编辑）或不用 Key（新建）。
    ...(apiKey.trim() === "" || apiKey === KEY_MASK ? {} : { apiKey: apiKey.trim() }),
    // 能力字段：探测读到的才带，读不到就不写（目录里没有 → 请求侧不会带模型不认的 effort）。
    ...capabilityFromDiscovered(discovered, modelId),
  });

  /**
   * **测试专用的草稿**：与提交草稿只差端点一处。
   *
   * 提交时，未被用户动过的目录路由端点会留空（让目录自己供，不覆盖它）；但**测试必须有一个
   * 可问的地址**：pi-ai 的目录里有一部分路由只有 provider 元数据、没有模型清单（实测 `zhipu`
   * 就是），那种路由的发现能力只能靠「端点 + Key 真发一次请求」才算数 —— 留空就会得到
   * `pi-ai ships no catalog for provider "zhipu"… set a baseURL`，用户读作「测试连接坏了」。
   * 所以这里把内置清单里的默认端点填回去，让测试真有东西可测。
   */
  const buildTestDraft = (): CustomModelDraft => {
    const draft = buildDraft();
    return { ...draft, endpoint: draft.endpoint !== "" ? draft.endpoint : provider.endpoint };
  };

  /**
   * 测试连接 —— 走 DSH 原生的 `llm/discoverModels`（宿主侧发起 HTTP，不受浏览器同源限制）。
   * 目录里自带清单的路由由适配器直接作答；其余（含手写网关、本地服务、只有元数据的目录路由）
   * 用表单当前显示的端点 + 用户刚输入的 Key 真发一次 `GET <baseURL>/models`。
   *
   * 成功时做两件事（本轮新增）：
   *  1. 把端点自报的模型 id **并入候选下拉框的最上面**（去重、保持端点给的顺序）；
   *  2. 用户**没填**模型名时，默认填入读到的**第一个**模型。
   *
   * ②只在「填空」时生效，不覆盖用户已输入的模型名 —— 测试的功能是"补全用户没**告诉我们的**信息"，
   * 而不是"改写用户已经做出的选择"。（编辑既有模型时 `modelName` 本就非空，天然不受影响。）
   */
  const runTest = async () => {
    if (onTest === undefined) return;
    setTest("testing");
    setTestNote("");
    try {
      const outcome = await onTest(buildTestDraft());
      if (outcome.ok) {
        setTest("ok");
        setTestNote(
          outcome.count === undefined || outcome.count === 0
            ? "连接成功"
            : `连接成功 · 端点报出 ${String(outcome.count)} 个模型`,
        );
        const found = outcome.models ?? [];
        if (found.length > 0) {
          // 只把清单交出去，**不自动勾选**：自动勾第一个会让「手填名字的人」平白多出一条模型。
          // 多选由用户自己在清单里点（或全选），见上方 可用模型 下拉。
          setDiscovered(found);
          if (initial !== undefined && modelName.trim() === "") setModelName(found[0].id);
        }
      } else {
        setTest("error");
        setTestNote(friendlyModelError(outcome.message ?? ""));
      }
    } catch (reason) {
      log.error("测试连接失败", { op: "test", where: "components/setting/AddModelDialog.tsx#runTest", fields: errorFields(reason) });
      setTest("error");
      setTestNote(friendlyModelError(reason));
    }
  };

  /**
   * 编辑模式：**打开弹窗就自动拉一次**可用模型清单。
   *
   * 编辑时下拉里原本只有「当前这一条」，服务商后来上新了模型也无从看见；动态拉一次，
   * 端点报什么就有什么（顺带把上下文窗口等能力字段带回来保存）。只跑一次，失败不影响编辑。
   */
  const [autoProbed, setAutoProbed] = useState(false);
  useEffect(() => {
    if (autoProbed || initial === undefined || onTest === undefined) return;
    setAutoProbed(true);
    void runTest();
  }, [autoProbed, initial, onTest, runTest]);

  // Key 的合法性判定与后端写入用的是同一份规则（vendor client/ui-settings-models/src/client/apiKey.ts）；
  // 掩码占位（编辑时未改 Key）不参与合法性校验。
  const keyFailure = apiKey === KEY_MASK ? undefined : apiKeyFailure(apiKey);
  const keyHint =
    keyFailure === "keyBlank"
      ? "API Key 只有空白字符"
      : keyFailure === "keyIllegalCharacters"
        ? "API Key 含非法字符（须为可打印 ASCII、不含空格，且不能是 NAME=value 形式）"
        : undefined;

  /**
   * 测试真正会去问的地址：用户填了就用填的；目录路由没填则退回内置清单里的默认端点
   * （与 {@link buildTestDraft} 同口径 —— 目录里没有模型清单的路由必须给地址才测得出东西）。
   */
  const probeEndpoint =
    endpoint.trim() !== "" ? endpoint.trim() : isCatalogRoute ? provider.endpoint : "";

  /**
   * 本次要提交的模型：勾选优先（来自测试结果的清单），否则用输入框里手填的名字。
   *
   * 两条路都合法 —— 「测试连接」不是提交的前置条件，它只是替用户把名字问出来、
   * 顺带带回能力参数（上下文长度等）；知道名字的人直接写就行。
   */
  /** 提交的模型：勾选优先；添加模式再并入手填的名字，编辑模式就是勾选出来的清单。 */
  const submitIds =
    initial === undefined
      ? Array.from(new Set([...picked, ...parseNames(modelName)]))
      : picked;

  // 提交门槛：目录路由不必给端点（端点由目录自己供），其余必须给；协议由我们按 OpenAI 兼容补齐。
  const canSubmit =
    submitIds.length > 0 &&
    routeId.length > 0 &&
    !routeInvalid &&
    (isCatalogRoute || endpoint.trim() !== "") &&
    keyFailure === undefined &&
    !submitting;

  /**
   * 提交：一次草稿数组（每个模型一条，能力字段各自从探测结果带出）。
   * 关窗由调用方决定（保存成功才关）—— 批量中途失败时弹窗要留着让用户重试。
   */
  const submit = async () => {
    if (!canSubmit) return;
    setSubmitting(true);
    setSubmitError("");
    try {
      await onSubmit(submitIds.map((id) => buildDraft(id)));
    } catch (err) {
      // 关窗由调用方决定（成功才关）；这里只负责把原因留在弹窗里，别让用户两眼一抹黑
      setSubmitError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const showTestButton = onTest !== undefined;

  return (
    <Overlay zIndex={1000}>
      <div className={styles.panel} role="dialog" aria-label={initial ? "编辑模型" : "添加自定义模型"}>
        <div className={styles.head}>
          <span className={styles.title}>{initial ? "编辑模型" : "添加自定义模型"}</span>
          <button className={styles.close} aria-label="关闭" onClick={onClose}>
            {ICONS["close"]}
          </button>
        </div>

        <div className={styles.body}>
          <div className={styles.chips}>
            {(["cloud", "local"] as ModelKind[]).map((k) => (
              <button
                key={k}
                type="button"
                className={k === kind ? `${styles.chip} ${styles.on}` : styles.chip}
                onClick={() => switchKind(k)}
              >
                {k === "cloud" ? "云端" : "本地"}
              </button>
            ))}
          </div>

          <div className={styles.label}>能力类型</div>
          <div className={styles.chips}>
            {CAPABILITY_META.map((c) => (
              <button
                key={c.id}
                type="button"
                className={cap === c.id ? `${styles.chip} ${styles.on}` : styles.chip}
                onClick={() => pickCap(c.id)}
              >
                {c.label}
              </button>
            ))}
          </div>

          <div className={styles.label}>服务商</div>
          <div className={styles.chips}>
            {options.map((o) => (
              <button
                key={o.id}
                type="button"
                className={o.id === providerId ? `${styles.chip} ${styles.on}` : styles.chip}
                onClick={() => pickProvider(o)}
              >
                <span className={styles.dot} style={{ background: o.color }} />
                {o.name}
              </button>
            ))}
          </div>

          {isCustom && (
            <>
              <div className={styles.label}>路由标识</div>
              <input
                className={styles.input}
                value={customRoute}
                placeholder="acme-gateway"
                spellCheck={false}
                onChange={(e) => {
                  setCustomRoute(e.target.value);
                  setTest("idle");
                  setTestNote("");
                  // 路由变了 ⇒ 目录自带清单也可能变，上一轮读到的实测清单一并作废。
                  setDiscovered([]);
                  setPicked([]);
                }}
              />
              <div className={styles.note}>
                小写字母开头，仅字母 / 数字 / 连字符（如 <code>acme-gateway</code>）。
                它同时是 DSH 里该路由的配置键与 API Key 的引用名前缀
                （<code>{(routeId === "" ? "ROUTE" : deriveKeyRef(routeId))}</code>）。
              </div>
            </>
          )}
          {routeInvalid && <div className={styles.status}>路由标识不合法：须小写字母开头，仅字母 / 数字 / 连字符</div>}

          <div className={styles.label}>接口地址</div>
          <input
            className={styles.input}
            value={endpoint}
            placeholder={
              isCatalogRoute
                ? `留空沿用目录默认（${provider.endpoint || "由 DSH 提供"}）`
                : "Base URL，如 https://api.deepseek.com/v1"
            }
            spellCheck={false}
            onChange={(e) => {
              setEndpoint(e.target.value);
              setEndpointTouched(true);
              setTest("idle");
              setTestNote("");
              // 换了地址，上一轮从旧地址读到的模型清单不再成立。
              setDiscovered([]);
              setPicked([]);
            }}
          />

          <div className={styles.label}>
            API Key
            <span className={styles.note}>
              {provider.needsKey
                ? "（留空表示不修改已保存的 Key；新建时留空则走服务商自带认证）"
                : "（可选 —— 本地服务通常不校验 Key；填了会和云端一样存进凭证库）"}
            </span>
          </div>
          {/* Key 输入框云端 / 本地一律显示：两边都可留空，填了都存（见 ProviderOption.needsKey）。 */}
          <div className={styles.combo}>
            <input
              className={`${styles.input} ${styles.inputWithBtn}`}
              type={showKey ? "text" : "password"}
              value={apiKey}
              placeholder={
                keyConfigured
                  ? "已保存，留空则不修改"
                  : provider.needsKey
                    ? "sk-..."
                    : "可选，如 sk-... / 网关令牌"
              }
              spellCheck={false}
              onChange={(e) => {
                setApiKey(e.target.value);
                setTest("idle");
                setTestNote("");
              }}
            />
            <button
              type="button"
              className={styles.comboToggle}
              aria-label={
                apiKey === KEY_MASK
                  ? "已保存的 Key 不可回显"
                  : showKey
                    ? "隐藏"
                    : "显示原文"
              }
              title={
                apiKey === KEY_MASK
                  ? "已保存的 API Key 出于安全原因不可回显（明文只进凭证库、无读取接口）；如需更换请输入新 Key"
                  : showKey
                    ? "隐藏"
                    : "显示原文"
              }
              disabled={apiKey === KEY_MASK}
              onClick={() => setShowKey((v) => !v)}
            >
              {showKey ? ICONS["eyeoff"] : ICONS["eye"]}
            </button>
          </div>

          <div className={styles.label}>
            可用模型
            <span className={styles.labelHint}>
              {initial === undefined
                ? "测试连接后从清单里勾选（可多选）；清单里没有的手填到下面"
                : "勾选的模型就是这家服务商保存的清单；取消勾选即从清单里移除"}
            </span>
          </div>
          {/* 多选下拉用 dasep-component 的共享组件（与数字员工创建页的 Skill 多选同源） */}
          <MultiSelectDropdown
            options={modelOptions}
            value={picked}
            onChange={setPicked}
            placeholder={
              modelOptions.length === 0
                ? "先点右下角「测试连接」拉取可用模型"
                : initial === undefined
                  ? `共 ${String(modelOptions.length)} 个可选 · 点开勾选（可多选）`
                  : `共 ${String(modelOptions.length)} 个可选 · 可再勾选一并新增`
            }
            // 2026-11-25：不再默认展开 —— 弹窗一打开下拉就自己弹出来会挡住下方的
            // 手填模型名输入框，也违背「先填端点/Key、需要时再点开看清单」的操作顺序。
            // 组件默认收起即所需行为（defaultOpen 默认 false），placeholder 已提示「点开勾选」。
            searchPlaceholder="搜索模型名…"
          />
          {initial === undefined && (
            <input
              className={`${styles.input} ${styles.manualInput}`}
              value={modelName}
              placeholder="清单里没有？直接填模型名，多个用逗号分隔"
              spellCheck={false}
              onChange={(e) => {
                setModelName(e.target.value);
                setTest("idle");
                setTestNote("");
              }}
            />
          )}
          {modelOptions.length > 0 && (
            <div className={styles.note}>
              {/* 讲清清单来源：很多用户以为「应该有一大堆」，其实自定义服务商没有内置候选 */}
              清单来源：
              {discovered.length > 0
                ? `端点实测 ${String(discovered.length)} 个`
                : "尚未测试连接"}
              {builtinCount > 0 ? ` · ${provider.name} 内置 ${String(builtinCount)} 个` : " · 该服务商无内置清单"}
            </div>
          )}
          {keyHint !== undefined && <div className={styles.status}>{keyHint}</div>}
        </div>

        <div className={styles.footer}>
          {/* 左侧留给状态：测试结果与提交失败原因都写在这一行，节省弹窗高度 */}
          <span className={styles.footStatus}>
            {test === "ok" && (
              <span className={`${styles.status} ${styles.ok}`}>
                {ICONS["check"]}
                {testNote === "" ? "连接成功" : testNote}
              </span>
            )}
            {test === "error" && (
              <span className={`${styles.status} ${styles.err}`}>{testNote}</span>
            )}
            {submitError !== "" && (
              <span className={`${styles.status} ${styles.err}`}>{submitError}</span>
            )}
          </span>
          {showTestButton && (
            <button
              type="button"
              className={styles.ghost}
              /**
               * ⚠️ 这里**不要求填模型名**。
               *
               * 「测试连接」的用途之一正是反查该端点有哪些模型（用户还不知道名字才要问端点）；
               * 要求先填名字会自相矛盾，而且死锁。只要有「问得出去的地址」就能点。
               */
              disabled={test === "testing" || probeEndpoint === ""}
              title={
                probeEndpoint === ""
                  ? "先填写接口地址"
                  : isCatalogRoute
                    ? "目录自带清单的路由直接作答；否则用内置端点 + Key 实测一次"
                    : "用当前地址与 Key 实测一次（GET <地址>/models）；读到的模型会列入上方"
              }
              onClick={() => void runTest()}
            >
              {test === "testing" ? "测试中…" : "测试连接"}
            </button>
          )}
          <button
            className={styles.primary}
            disabled={!canSubmit}
            onClick={() => void submit()}
          >
            {initial
              ? submitting
                ? "保存中…"
                : submitIds.length > 1
                  ? `保存 ${String(submitIds.length)} 个模型`
                  : "保存"
              : submitting
                ? "添加中…"
                : submitIds.length > 1
                  ? `添加 ${String(submitIds.length)} 个模型`
                  : "添加模型"}
          </button>
        </div>
      </div>
    </Overlay>
  );
}
