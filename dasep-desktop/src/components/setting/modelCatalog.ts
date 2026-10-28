/**
 * 模型与智能 · 展示层类型（对齐 DeepSeek Harness 的 provider → models 结构）。
 *
 * 真实数据由 `configuredModels.model.ts` 从 DSH 存储投影而来；本文件只放类型与
 * 展示元数据（`CAPABILITY_META`）。文件底部的 `modelProviders` 是**早期 mock，已无生产引用**，
 * 保留仅为历史对照 —— 新代码不要再读它。
 */

import type { ModelSource } from "@dasep-ai/component/src/chat-view/services/types.ts";

export type ModelKind = "cloud" | "local";

/** 模型能力分类。 */
export type ModelCapability = "llm" | "embedding" | "rerank";

export interface SettingModel {
  id: string;
  name: string;
  /** 规格/能力描述（模型 id、上下文、是否推理模型等）。 */
  note: string;
  kind: ModelKind;
  /** 能力分类，缺省视为 llm。 */
  cap?: ModelCapability;
  /** 本地模型的运行状态：ready=运行中，off=未启动。云端不填。 */
  status?: "ready" | "off";
  /** 来源：cloud=企业统管（只读），local=用户自配。缺省按 local 处理。 */
  source?: ModelSource;
  /**
   * 这一条能否由本页删除 —— 语义照搬 DSH 原生页的 `removable`：
   * **只有「用户层拥有、且基座层没有」的配置才可删**（`hasPath(user) && !hasPath(base)`）。
   * 由基座 / 适配器代码自带的条目即便出现在列表里也删不掉，删了下次加载还会回来。
   */
  removable?: boolean;
  /** 该模型所属路由的凭证尚未配置（列表里提示「缺 Key」，不影响是否列出）。 */
  keyMissing?: boolean;
}

export interface SettingProvider {
  id: string;
  name: string;
  /** 头像字母。 */
  initial: string;
  /** 头像底色。 */
  color: string;
  kind: ModelKind;
  /** 云端=连接状态，本地=服务地址。 */
  status?: string;
  endpoint?: string;
  /**
   * 只读分组：企业统管（云端下发）的 provider —— 删了下次拉取还会回来，且不该由成员改，
   * 因此列表里不给「编辑 / 删除」（`ModelList.tsx` 据此隐藏按钮）。
   * 用户自配的分组不带这个标记。
   */
  locked?: boolean;
  /**
   * 来源：`cloud` = 企业统管（云端下发），`local` = 用户自配。缺省按 `local` 处理。
   * LLM 组按 `apiKeyEnv` 是否云端标记串判定；Embedding / Rerank 组按条目的 `source` 判定。
   */
  source?: ModelSource;
  /** 该组路由的凭证引用**已配置**（用于编辑弹窗把 Key 框的占位换成「留空则不修改」）。 */
  keyConfigured?: boolean;
  models: SettingModel[];
}

export const modelProviders: SettingProvider[] = [
  {
    id: "deepseek",
    name: "DeepSeek",
    initial: "D",
    color: "#4d6bfe",
    kind: "cloud",
    status: "已连接",
    models: [
      { id: "deepseek-v3", name: "DeepSeek-V3", note: "deepseek-chat · 128K · 支持工具调用", kind: "cloud" },
      { id: "deepseek-r1", name: "DeepSeek-R1", note: "deepseek-reasoner · 推理模型 · 64K", kind: "cloud" },
    ],
  },
  {
    id: "openai",
    name: "OpenAI",
    initial: "O",
    color: "#10a37f",
    kind: "cloud",
    status: "已连接",
    models: [
      { id: "gpt-4o", name: "GPT-4o", note: "多模态 · 128K", kind: "cloud" },
      { id: "o3", name: "o3", note: "推理模型 · 200K", kind: "cloud" },
    ],
  },
  {
    id: "anthropic",
    name: "Anthropic",
    initial: "A",
    color: "#d97757",
    kind: "cloud",
    status: "已连接",
    models: [{ id: "claude-3-7-sonnet", name: "Claude 3.7 Sonnet", note: "扩展思考 · 200K", kind: "cloud" }],
  },
  {
    id: "zhipu",
    name: "智谱 AI",
    initial: "智",
    color: "#3b5bdb",
    kind: "cloud",
    status: "已连接",
    models: [
      { id: "glm-4-5", name: "GLM-4.5", note: "128K · 工具调用", kind: "cloud", cap: "llm" },
      { id: "embedding-3", name: "embedding-3", note: "向量化 · 2048 维", kind: "cloud", cap: "embedding" },
      { id: "rerank", name: "rerank", note: "结果重排 · 中文优化", kind: "cloud", cap: "rerank" },
    ],
  },
  {
    id: "ollama",
    name: "Ollama",
    initial: "OL",
    color: "#0ea5e9",
    kind: "local",
    endpoint: "http://localhost:11434",
    models: [
      { id: "qwen2-5-7b", name: "Qwen2.5 7B", note: "7B · Q4_K_M · 本地推理", kind: "local", status: "ready", cap: "llm" },
      { id: "llama-3-1-8b", name: "Llama 3.1 8B", note: "8B · Q4_0 · 本地推理", kind: "local", status: "off", cap: "llm" },
      { id: "nomic-embed-text", name: "nomic-embed-text", note: "向量化 · 768 维 · 本地", kind: "local", status: "ready", cap: "embedding" },
    ],
  },
  {
    id: "lmstudio",
    name: "LM Studio",
    initial: "LM",
    color: "#a78bfa",
    kind: "local",
    endpoint: "http://localhost:1234",
    models: [
      { id: "r1-distill-7b", name: "DeepSeek-R1-Distill 7B", note: "7B · 蒸馏推理 · 本地推理", kind: "local", status: "ready", cap: "llm" },
      { id: "bge-reranker-v2-m3", name: "BGE-Reranker-v2-m3", note: "结果重排 · 本地", kind: "local", status: "off", cap: "rerank" },
    ],
  },
];

/** 能力分类的展示元数据（默认模型 / 我的模型两块共用）。 */
export const CAPABILITY_META: { id: ModelCapability; label: string; desc: string; color: string }[] = [
  { id: "llm", label: "主模型", desc: "对话、推理与工具调用", color: "#4d6bfe" },
  { id: "embedding", label: "Embedding", desc: "文本向量化，用于知识库检索，知识库向量生成", color: "#10a37f" },
  { id: "rerank", label: "Rerank", desc: "检索结果重排，提升命中质量", color: "#d97757" },
];

/**
 * 企业统管（云端下发）的模型在设置页的展示形态。
 *
 * 来自 DSH 存储：LLM 取 `llm-pi-ai.providers` 里 `apiKeyEnv` 带云端标记的路由，
 * Embedding / Rerank 取 `dasep-models.models` 里 `source === 'cloud'` 的条目。
 * 全为 `null` 表示企业尚未下发（配置面显示空态，不编造默认值）。
 */
export interface OrgModelView {
  cap: ModelCapability;
  /**
   * 与「三个默认模型下拉」**同一个 id 空间** —— LLM 为 `<route>:<modelId>`（`llmModelId`），
   * Embedding / Rerank 为 `dasepModelId(entry)`（见 configuredModels.model.ts）。
   * 默认模型联动要靠它把「跟随企业默认」对到具体模型上；取不到模型清单时为空串
   * （调用方须据此判「标识不明」，别拿空 id 去写 config.yml）。
   */
  id: string;
  /** 模型展示名。 */
  name: string;
  /** 供应商展示名。 */
  provider: string;
  /** 供应商头像字母。 */
  initial: string;
  /** 供应商头像底色。 */
  color: string;
  /**
   * 模型能力（与自定义模型**同一套字段**，云端下发什么就带什么）。
   *
   * 铁律：**读不到就是 `undefined`，一个都不编**。尤其 `defaultEffort` —— 它只在
   * 档案里真的声明了推理档位时才会有值；没读到配置即「不支持推理」，绝不拿它兜底
   * 给请求塞一个模型不认的 effort（vendor 会硬抛 UNSUPPORTED_REASONING_EFFORT）。
   */
  /** 上下文窗口（token）。 */
  contextWindow?: number;
  /** 最大输出 token。 */
  maxTokens?: number;
  /** 接受的输入模态。 */
  input?: string[];
  /** 支持的推理档位；`false` = 明确不支持；`undefined` = 没读到（按不支持处理）。 */
  reasoningEfforts?: false | Record<string, string>;
  /** 默认推理档位（route 级 `reasoning`）—— 仅在上面档位真的存在时才有意义。 */
  defaultEffort?: string;
}

/** 三类能力各自的企业统管模型；无则为 `null`。 */
export type OrgModels = Record<ModelCapability, OrgModelView | null>;
