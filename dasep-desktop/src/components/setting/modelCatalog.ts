/**
 * 模型与智能 · mock 目录（对齐 DeepSeek Harness 的 provider → models 结构）。
 *
 * 仅用于「已配置模型」列表的展示与联动，不接真实 DSH：provider 分云端第三方与本地两类，
 * 本地 provider 带 endpoint 与运行状态。接入真实目录时用 `session/modelCatalog` 的 groups 替换即可。
 */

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
   * 只读分组：仅用于**下拉框可选池**里的 DSH 内置 / 账号 provider（`catalogProviders` 产出），
   * 列表里不提供编辑与删除。「已配置的模型」列表只含配置里真实存在的条目
   * （`llm-pi-ai.providers` / `dasep-models`），所以那里不会出现 locked 行 —— 保留这个判断只是防御。
   */
  locked?: boolean;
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
export const CAPABILITY_META: { id: ModelCapability; label: string; desc: string }[] = [
  { id: "llm", label: "主模型", desc: "对话、推理与工具调用" },
  { id: "embedding", label: "Embedding", desc: "文本向量化，用于知识库检索" },
  { id: "rerank", label: "Rerank", desc: "检索结果重排，提升命中质量" },
];

/** 企业统一设置的默认模型（员工不可修改）。 */
export interface DefaultAssignment {
  provider: string;
  name: string;
  initial: string;
  color: string;
}

export const orgDefaults: Record<ModelCapability, DefaultAssignment> = {
  llm: { provider: "DeepSeek", name: "DeepSeek-V3", initial: "D", color: "#4d6bfe" },
  embedding: { provider: "智谱 AI", name: "embedding-3", initial: "智", color: "#3b5bdb" },
  rerank: { provider: "硅基流动", name: "BGE-Reranker-v2-m3", initial: "硅", color: "#4f46e5" },
};
