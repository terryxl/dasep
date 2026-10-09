import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Overlay from "../Overlay";
import { ICONS } from "../icons";
import {
  CAPABILITY_META,
  type ModelCapability,
  type ModelKind,
} from "./modelCatalog";
import styles from "../../styles/add-model-dialog.module.scss";

/**
 * AddModelDialog —— 「添加自定义模型」弹窗（模型与智能页顶栏动作触发）。
 *
 * 底层复用公共 `Overlay`（叠在设置弹窗之上，故 zIndex=1000）；
 * 支持：类型（云端第三方 / 本地）→ 服务商 → 模型名 / 接口地址 / API Key，
 * 并提供「测试连接」（模拟，仅演示联动）。Esc 用捕获阶段拦截，避免连带关闭设置弹窗。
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
  providerId: string;
  providerName: string;
  initial: string;
  color: string;
  kind: ModelKind;
  endpoint: string;
  modelName: string;
  /** 能力类型：主模型 / Embedding / Rerank。 */
  cap: ModelCapability;
}

type TestState = "idle" | "testing" | "ok" | "error";

export default function AddModelDialog({
  onClose,
  onSubmit,
  initial,
}: {
  onClose: () => void;
  onSubmit: (draft: CustomModelDraft) => void;
  /** 传入则为「编辑」模式：预填该模型的配置。 */
  initial?: CustomModelDraft;
}) {
  const initKind = initial?.kind ?? "cloud";
  const initOptions = initKind === "cloud" ? CLOUD_PROVIDERS : LOCAL_PROVIDERS;
  const initProviderId = initOptions.some((o) => o.id === initial?.providerId)
    ? (initial as CustomModelDraft).providerId
    : initOptions[0].id;
  const [kind, setKind] = useState<ModelKind>(initKind);
  const options = kind === "cloud" ? CLOUD_PROVIDERS : LOCAL_PROVIDERS;
  const [providerId, setProviderId] = useState(initProviderId);
  const provider = options.find((o) => o.id === providerId) ?? options[0];
  const [modelName, setModelName] = useState(initial?.modelName ?? "");
  const [endpoint, setEndpoint] = useState(initial?.endpoint ?? provider.endpoint);
  const [cap, setCap] = useState<ModelCapability>(initial?.cap ?? "llm");
  const [apiKey, setApiKey] = useState("");
  const [test, setTest] = useState<TestState>("idle");
  const [comboOpen, setComboOpen] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number; width: number } | null>(null);

  const comboRef = useRef<HTMLDivElement>(null);
  const timer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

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

  // 候选下拉经 Portal 挂到 body（fixed 定位），避免被弹窗的 overflow 裁掉
  useEffect(() => {
    if (!comboOpen) return;
    const update = () => {
      const r = comboRef.current?.getBoundingClientRect();
      if (r) setMenuPos({ top: r.bottom + 6, left: r.left, width: r.width });
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [comboOpen]);

  const switchKind = (next: ModelKind) => {
    if (next === kind) return;
    const opts = next === "cloud" ? CLOUD_PROVIDERS : LOCAL_PROVIDERS;
    setKind(next);
    setProviderId(opts[0].id);
    setModelName("");
    setEndpoint(opts[0].endpoint);
    setApiKey("");
    setTest("idle");
    setComboOpen(false);
  };

  const pickProvider = (o: ProviderOption) => {
    setProviderId(o.id);
    setModelName("");
    setEndpoint(o.endpoint);
    setTest("idle");
    setComboOpen(false);
  };

  // 已知清单 → 可下拉选择；同时输入框仍可自由填写（可选可填）。
  // 候选按能力类型过滤：主模型 → models，Embedding → embeddingModels，Rerank → rerankModels。
  const candidates =
    cap === "embedding"
      ? (provider.embeddingModels ?? [])
      : cap === "rerank"
        ? (provider.rerankModels ?? [])
        : provider.models;
  const suggestions = candidates.filter(
    (m) => m.toLowerCase().includes(modelName.trim().toLowerCase()) && m !== modelName,
  );

  const pickCap = (next: ModelCapability) => {
    if (next === cap) return;
    setCap(next);
    setModelName("");
    setTest("idle");
    setComboOpen(false);
  };

  const runTest = () => {
    setTest("testing");
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      setTest(endpoint.trim() !== "" && (!provider.needsKey || apiKey.trim() !== "") ? "ok" : "error");
    }, 900);
  };

  const canSubmit =
    modelName.trim() !== "" && endpoint.trim() !== "" && (!provider.needsKey || apiKey.trim() !== "");

  const submit = () => {
    if (!canSubmit) return;
    onSubmit({
      providerId: provider.id,
      providerName: provider.name,
      initial: provider.initial,
      color: provider.color,
      kind,
      endpoint: endpoint.trim(),
      modelName: modelName.trim(),
      cap,
    });
    onClose();
  };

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

          <div className={styles.label}>接口地址</div>
          <input
            className={styles.input}
            value={endpoint}
            placeholder="Base URL，如 https://api.deepseek.com/v1"
            spellCheck={false}
            onChange={(e) => {
              setEndpoint(e.target.value);
              setTest("idle");
            }}
          />

          <div className={styles.label}>API Key</div>
          {provider.needsKey ? (
            <div className={styles.combo}>
              <input
                className={`${styles.input} ${styles.inputWithBtn}`}
                type={showKey ? "text" : "password"}
                value={apiKey}
                placeholder="sk-..."
                spellCheck={false}
                onChange={(e) => {
                  setApiKey(e.target.value);
                  setTest("idle");
                }}
              />
              <button
                type="button"
                className={styles.comboToggle}
                aria-label={showKey ? "隐藏" : "显示原文"}
                title={showKey ? "隐藏" : "显示原文"}
                onClick={() => setShowKey((v) => !v)}
              >
                {showKey ? ICONS["eyeoff"] : ICONS["eye"]}
              </button>
            </div>
          ) : (
            <div className={styles.note}>本地服务无需 API Key</div>
          )}

          <div className={styles.label}>模型名称</div>
          <div className={styles.combo} ref={comboRef}>
            <input
              className={styles.input}
              value={modelName}
              placeholder={candidates.length > 0 ? "选择或输入模型名" : "如 deepseek-chat / qwen2.5:7b"}
              spellCheck={false}
              onChange={(e) => {
                setModelName(e.target.value);
                setTest("idle");
                setComboOpen(true);
              }}
              onFocus={() => candidates.length > 0 && setComboOpen(true)}
              onBlur={() => window.setTimeout(() => setComboOpen(false), 120)}
            />
            {candidates.length > 0 && (
              <button
                type="button"
                className={styles.comboToggle}
                aria-label="展开模型列表"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setComboOpen((v) => !v)}
              >
                {ICONS["down"]}
              </button>
            )}
          </div>

          {comboOpen &&
            menuPos &&
            suggestions.length > 0 &&
            createPortal(
              <div
                className={styles.comboMenu}
                style={{ top: menuPos.top, left: menuPos.left, width: menuPos.width }}
              >
                {suggestions.map((m) => (
                  <button
                    key={m}
                    type="button"
                    className={styles.comboItem}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      setModelName(m);
                      setTest("idle");
                      setComboOpen(false);
                    }}
                  >
                    {m}
                  </button>
                ))}
              </div>,
              document.body,
            )}

          <div className={styles.testRow}>
            <button
              type="button"
              className={styles.testBtn}
              disabled={test === "testing" || endpoint.trim() === ""}
              onClick={runTest}
            >
              {test === "testing" ? "测试中…" : "测试连接"}
            </button>
            {test === "ok" && (
              <span className={`${styles.status} ${styles.ok}`}>
                {ICONS["check"]}
                连接成功
              </span>
            )}
            {test === "error" && <span className={`${styles.status} ${styles.err}`}>连接失败，请检查地址与 Key</span>}
          </div>
        </div>

        <div className={styles.footer}>
          <button className={styles.ghost} onClick={onClose}>
            取消
          </button>
          <button className={styles.primary} disabled={!canSubmit} onClick={submit}>
            {initial ? "保存" : "添加模型"}
          </button>
        </div>
      </div>
    </Overlay>
  );
}
