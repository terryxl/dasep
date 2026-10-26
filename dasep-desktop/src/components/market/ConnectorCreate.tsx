import { useEffect, useMemo, useState } from "react";
import type { ConnectorInstance, ConnectorInstanceConfig, ConnectorProfile } from "@dasep-ai/common";
import MarketCreateDialog from "./MarketCreateDialog";
import Segmented from "../setting/Segmented";
import type { CreatedConn } from "./market.data";
import styles from "../../styles/market.module.scss";

const SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,32}$/;

/** 由显示名派生合法 MCP namespace（serverName）：ASCII 合规直接用；含中文 / 特殊字符则清理，
 *  清理后仍为空则回退到 `<profileCode>-<4位随机>`。显示名（中文等）与 namespace（DSH 规则）解耦。 */
const deriveServerName = (raw: string, profileCode: string): string => {
  const v = raw.trim();
  if (SERVER_NAME_RE.test(v)) return v.slice(0, 32);
  const cleaned = v.replace(/[^A-Za-z0-9_-]/g, "");
  return (cleaned.length > 0 ? cleaned : `${profileCode}-${Math.random().toString(36).slice(2, 6)}`).slice(0, 32);
};

/** 「＋ 新加」自定义连接器挂靠的 profile（宿主 SEED_PROFILES 预置；宿主校验 profileCode 必须存在）。 */
const CUSTOM_PROFILE_CODE = "custom";

/** 传输类型（表单下拉口径；提交时 http → streamable-http）。 */
type TransportSel = "stdio" | "http";
/** 配置输入方式：字段（命令+参数+环境变量 / URL+Headers）或 JSON（整段粘贴）。 */
type InputMode = "fields" | "json";

/** 名称 / 值可增删行（环境变量、Headers 共用）。 */
interface KvRow {
  k: string;
  v: string;
}

const emptyKv = (): KvRow => ({ k: "", v: "" });

/** 行列表 → 对象；全空返回 undefined（省略字段）。 */
function kvOf(rows: KvRow[]): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const r of rows) {
    const k = r.k.trim();
    if (k !== "") out[k] = r.v.trim();
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** JSON 模式输入框 placeholder（与宿主 createInstance 支持的字段一致）。 */
const JSON_PLACEHOLDER = `{
  "type": "stdio",
  "command": "C:\\\\Users\\\\…\\\\node.exe",
  "args": ["C:\\\\Users\\\\…\\\\server.js"],
  "env": {
    "NODE_PATH": "…",
    "NODE_OPTIONS": "--no-warnings"
  },
  "disabled": false
}`;

/** JSON 模式解析结果（实时解析，提交与按钮可用性共用）。 */
interface ParsedJson {
  ok: boolean;
  transport: "stdio" | "streamable-http";
  config?: Record<string, unknown>;
  err?: string;
}

/**
 * 创建 / 编辑连接器实例表单（对齐「新建自定义连接器」设计稿）。
 *
 * 第一行：服务器名称（MCP namespace）+ 传输类型（STDIO / HTTP 下拉）；
 * 其下「字段 / JSON」两种配置方式（tab 风格对齐「设置·模型与智能」）：
 * - 字段 · STDIO：命令 + 参数（可增删行）+ 环境变量（名称/值，可增删行）；
 * - 字段 · HTTP：服务器 URL + 自定义 Headers（名称/值，可增删行）；
 * - JSON：整段粘贴，type 支持 stdio / http（streamable-http）。
 * 提交走 dasep-connectors/create（创建）或 /update（编辑）：入 dasep_connector_instance 库；
 * 「启用」在详情页完成。
 * profileCode：卡片 / 详情「接入」带类型（initialProfileCode，如 mcp-memory）；
 * 「＋ 新加」自定义连接器挂 custom profile（宿主 seed 预置）。
 * 底部「测试连接」走 dasep-connectors/test（仅探测，不入库）。
 */
export default function ConnectorCreate({
  profiles,
  initialProfileCode,
  editValue,
  onSubmit,
  onUpdate,
  onSave,
  onTest,
  onClose,
}: {
  /** 连接器类型目录（dasep_connector_profile，来自 DB；用于取预填模板与传输初值）。 */
  profiles: ConnectorProfile[];
  /** 预选的连接器类型（卡片 / 详情「接入」带过来，如 db-mcp-memory 去掉前缀的 mcp-memory）。 */
  initialProfileCode?: string;
  /** 编辑态：传入已存在的实例（预填并走 /update）；缺省为创建态。 */
  editValue?: ConnectorInstance;
  /** 创建态提交（接入）：走 dasep-connectors/create（落库 + 真探测 + 启用）。 */
  onSubmit?: (value: CreatedConn) => Promise<void>;
  /** 创建态「保存」：仅落库（state=created，不探测、不自动连接），与 onSubmit 的「接入」区分。 */
  onSave?: (value: CreatedConn) => Promise<void>;
  /** 编辑态提交：走 dasep-connectors/update。 */
  onUpdate?: (value: { serverName: string; name: string; transport: "stdio" | "streamable-http"; config: ConnectorInstanceConfig }) => Promise<void>;
  /** 测试连接：走 dasep-connectors/test，返回 { ok, message }。 */
  onTest?: (input: { transport: "stdio" | "streamable-http"; config: ConnectorInstanceConfig }) => Promise<{ ok: boolean; message: string }>;
  onClose: () => void;
}) {
  const isEdit = editValue !== undefined;
  const evConfig = (editValue?.config ?? null) as Record<string, unknown> | null;
  const ec = evConfig as Record<string, unknown> | null;

  const profileCode = initialProfileCode ?? editValue?.profileCode ?? CUSTOM_PROFILE_CODE;
  const profile = useMemo(
    () => profiles.find((p) => p.code === profileCode) ?? null,
    [profiles, profileCode],
  );

  const [transportSel, setTransportSel] = useState<TransportSel>(
    isEdit
      ? editValue!.transport === "streamable-http"
        ? "http"
        : "stdio"
      : profile?.transport === "streamable-http"
        ? "http"
        : "stdio",
  );
  const [mode, setMode] = useState<InputMode>("fields");
  // 实例名输入草稿：创建态同时充当 serverName（须过 namespace 规则）；编辑态只是展示名
  //（serverName 以 editValue 为准、不可改，update 以它为键）。
  // 创建态预填：bundled 类型（如 mcp-memory）用 profileCode 作服务器名称默认值（可改）；
  // custom（自定义连接器）无默认，留空手填。
  const [nameDraft, setNameDraft] = useState(
    isEdit ? editValue!.name : profileCode !== CUSTOM_PROFILE_CODE ? profileCode : "",
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 字段模式 · stdio：命令 + 参数行 + 环境变量行（编辑态优先用实例配置；否则用 profile 模板）
  const [command, setCommand] = useState(
    typeof ec?.command === "string" ? ec.command : (profile?.command ?? ""),
  );
  const [argsRows, setArgsRows] = useState<string[]>(
    Array.isArray(ec?.args)
      ? (ec!.args as string[])
      : profile?.args !== undefined && profile.args.length > 0
        ? [...profile.args]
        : [],
  );
  const [envRows, setEnvRows] = useState<KvRow[]>(
    ec?.env !== undefined && typeof ec.env === "object" && ec.env !== null
      ? Object.entries(ec.env as Record<string, string>).map(([k, v]) => ({ k, v }))
      : profile?.env !== undefined && Object.keys(profile.env).length > 0
        ? Object.entries(profile.env).map(([k, v]) => ({ k, v }))
        : [],
  );
  // 字段模式 · http：URL + Headers 行（编辑态优先用实例配置；否则用 profile 模板）
  const [url, setUrl] = useState(
    typeof ec?.url === "string" ? ec.url : (profile?.url ?? ""),
  );
  const [headerRows, setHeaderRows] = useState<KvRow[]>(
    ec?.headers !== undefined && typeof ec.headers === "object" && ec.headers !== null
      ? Object.entries(ec.headers as Record<string, string>).map(([k, v]) => ({ k, v }))
      : [],
  );
  // JSON 模式：整段文本（进入时若为空则按当前字段生成模板）
  const [jsonText, setJsonText] = useState("");

  const isHttp = transportSel === "http";

  /** 由当前字段值 + 指定传输类型生成 JSON 文本（传输下拉 / 任一字段输入变化都会重新生成，JSON tab 与之联动）。 */
  const templateFor = (t: TransportSel): string => {
    if (t === "http") {
      return JSON.stringify({ type: "http", url: url.trim(), headers: kvOf(headerRows) ?? {} }, null, 2);
    }
    return JSON.stringify(
      {
        type: "stdio",
        command: command.trim(),
        args: argsRows.map((a) => a.trim()).filter((a) => a !== ""),
        env: kvOf(envRows) ?? {},
        disabled: false,
      },
      null,
      2,
    );
  };
  const buildTemplate = (): string => templateFor(isHttp ? "http" : "stdio");
  /** 字段 tab 任一输入变化 → 自动重生成 JSON 文本（保持 JSON 与下拉框、字段输入一致）。
   *  用 useEffect 依赖最新 state，避免 onChange 内闭包旧值导致 JSON 不随字段更新（见需求反馈）。 */
  useEffect(() => {
    if (mode === "fields") setJsonText(buildTemplate());
  }, [command, argsRows, envRows, url, headerRows, transportSel, mode]);

  /** 由解析后的 JSON 回填字段（JSON tab → 字段 tab 双向联动）。仅在 JSON 合法时调用。 */
  const applyParsedToFields = (p: ParsedJson) => {
    setTransportSel(p.transport === "streamable-http" ? "http" : "stdio");
    const cfg = p.config ?? {};
    if (p.transport === "streamable-http") {
      setUrl(typeof cfg.url === "string" ? cfg.url : "");
      setHeaderRows(
        cfg.headers !== undefined && typeof cfg.headers === "object" && cfg.headers !== null
          ? Object.entries(cfg.headers as Record<string, string>).map(([k, v]) => ({ k, v }))
          : [],
      );
    } else {
      setCommand(typeof cfg.command === "string" ? cfg.command : "");
      setArgsRows(Array.isArray(cfg.args) ? (cfg.args as unknown[]).map(String) : []);
      setEnvRows(
        cfg.env !== undefined && typeof cfg.env === "object" && cfg.env !== null
          ? Object.entries(cfg.env as Record<string, string>).map(([k, v]) => ({ k, v }))
          : [],
      );
    }
  };

  const switchMode = (m: InputMode) => {
    if (m === "json") {
      // 进入 JSON：若为空则按当前字段生成模板
      if (jsonText.trim() === "") setJsonText(buildTemplate());
    } else {
      // 进入字段：若 JSON 合法则回填字段（双向联动）
      if (parsedJson.ok && parsedJson.config !== undefined) applyParsedToFields(parsedJson);
    }
    setMode(m);
  };

  /** JSON 实时解析：type 决定传输（http / streamable-http → streamable-http，其余 → stdio）。 */
  const parsedJson = useMemo<ParsedJson>(() => {
    const fallback: "stdio" | "streamable-http" = isHttp ? "streamable-http" : "stdio";
    const txt = jsonText.trim();
    if (txt === "") return { ok: false, transport: fallback };
    let obj: unknown;
    try {
      obj = JSON.parse(txt);
    } catch (e) {
      return { ok: false, transport: fallback, err: `JSON 语法错误：${e instanceof Error ? e.message : String(e)}` };
    }
    if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
      return { ok: false, transport: fallback, err: "JSON 必须是一个对象" };
    }
    const o = obj as Record<string, unknown>;
    const rawType = typeof o.type === "string" ? o.type.trim().toLowerCase() : fallback === "streamable-http" ? "http" : "stdio";
    const transport: "stdio" | "streamable-http" =
      rawType === "http" || rawType === "streamable-http" ? "streamable-http" : "stdio";
    if (transport === "stdio") {
      const command = typeof o.command === "string" ? o.command.trim() : "";
      if (command === "") return { ok: false, transport, err: "stdio 需要 command 字段（本地命令）" };
      const args = Array.isArray(o.args) ? o.args.map((a) => String(a)) : [];
      const env =
        o.env !== undefined && typeof o.env === "object" && o.env !== null && !Array.isArray(o.env)
          ? (o.env as Record<string, string>)
          : {};
      const config: Record<string, unknown> = { command, args };
      if (Object.keys(env).length > 0) config.env = env;
      return { ok: true, transport, config };
    }
    const parsedUrl = typeof o.url === "string" ? o.url.trim() : "";
    if (parsedUrl === "") return { ok: false, transport, err: "HTTP 需要 url 字段（端点地址）" };
    const headers =
      o.headers !== undefined && typeof o.headers === "object" && o.headers !== null && !Array.isArray(o.headers)
        ? (o.headers as Record<string, string>)
        : {};
    const config: Record<string, unknown> = { url: parsedUrl };
    if (Object.keys(headers).length > 0) config.headers = headers;
    return { ok: true, transport, config };
  }, [jsonText, isHttp]);

  /** 由当前表单态拼出 { transport, config }；非法返回 null（提交 / 测试前都先过这关）。 */
  const buildPayload = (): { transport: "stdio" | "streamable-http"; config: Record<string, unknown> } | null => {
    if (mode === "fields") {
      const transport: "stdio" | "streamable-http" = isHttp ? "streamable-http" : "stdio";
      if (transport === "stdio") {
        const cmd = command.trim();
        if (cmd === "") return null;
        const config: Record<string, unknown> = {
          command: cmd,
          args: argsRows.map((a) => a.trim()).filter((a) => a !== ""),
        };
        const env = kvOf(envRows);
        if (env !== undefined) config.env = env;
        return { transport, config };
      }
      const endpoint = url.trim();
      if (endpoint === "") return null;
      const config: Record<string, unknown> = { url: endpoint };
      const headers = kvOf(headerRows);
      if (headers !== undefined) config.headers = headers;
      return { transport, config };
    }
    if (!parsedJson.ok || parsedJson.config === undefined) return null;
    return { transport: parsedJson.transport, config: parsedJson.config };
  };

  // 创建态：输入值即 serverName，须过 MCP namespace 规则；编辑态：输入值只是实例名（非空即可）。
  // 创建态：本字段即「显示名」，允许中文等任意字符（中文会被自动派生为合法 MCP namespace）；
  // 仅校验非空。编辑态 serverName 固定（不可改），此处 nameDraft 仅作展示名。
  const serverNameValid = nameDraft.trim() !== "";
  const canSubmit =
    serverNameValid &&
    !submitting &&
    (mode === "fields"
      ? isHttp
        ? url.trim() !== ""
        : command.trim() !== ""
      : parsedJson.ok);
  const canTest =
    !submitting &&
    (mode === "fields" ? (isHttp ? url.trim() !== "" : command.trim() !== "") : parsedJson.ok);

  const submit = async () => {
    const payload = buildPayload();
    if (payload === null || submitting) return;
    if (!serverNameValid) {
      setError("请输入名称（1–64 字符）");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      if (isEdit && onUpdate !== undefined) {
        await onUpdate({
          serverName: editValue!.serverName,
          name: nameDraft.trim(),
          transport: payload.transport,
          config: payload.config as ConnectorInstanceConfig,
        });
      } else if (onSubmit !== undefined) {
        await onSubmit({
          profileCode,
          // serverName：由显示名派生的合法 MCP namespace（中文等自动清理 / 回退）；
          // name：用户输入的显示名（可含中文，卡片 / 实例列表以它展示）。
          serverName: deriveServerName(nameDraft, profileCode),
          name: nameDraft.trim(),
          transport: payload.transport,
          config: payload.config,
        });
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setSubmitting(false);
    }
  };

  /** 仅保存（不接入）：创建态走 onSave（落库、不探测、不自动连接）；编辑态走 onUpdate。 */
  const save = async () => {
    const payload = buildPayload();
    if (payload === null || submitting) return;
    if (!serverNameValid) {
      setError("请输入名称（1–64 字符）");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      if (isEdit && onUpdate !== undefined) {
        await onUpdate({
          serverName: editValue!.serverName,
          name: nameDraft.trim(),
          transport: payload.transport,
          config: payload.config as ConnectorInstanceConfig,
        });
      } else if (onSave !== undefined) {
        await onSave({
          profileCode,
          serverName: deriveServerName(nameDraft, profileCode),
          name: nameDraft.trim(),
          transport: payload.transport,
          config: payload.config,
        });
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setSubmitting(false);
    }
  };

  const [testing, setTesting] = useState(false);
  const [testMsg, setTestMsg] = useState<{ ok: boolean; message: string } | null>(null);
  const handleTest = async () => {
    const payload = buildPayload();
    if (payload === null || testing || onTest === undefined) return;
    setTesting(true);
    setTestMsg(null);
    try {
      const r = await onTest({ transport: payload.transport, config: payload.config as ConnectorInstanceConfig });
      setTestMsg({ ok: r.ok, message: r.message });
    } catch (e) {
      setTestMsg({ ok: false, message: e instanceof Error ? e.message : String(e) });
    } finally {
      setTesting(false);
    }
  };

  // 名称即显示名，不再做 namespace 强校验（serverName 由 deriveServerName 派生，保证合法），该错误分支移除。
  const transportInvalid = false;

  return (
    <MarketCreateDialog
      title={isEdit ? "编辑连接器" : (profile?.name ? `配置「${profile.name}」连接` : "配置连接器")}
      color="#22d3ee"
      submitLabel={isEdit ? "保存" : "接入"}
      plainSubmit
      canSubmit={canSubmit}
      busy={submitting}
      error={error}
      showCancel={false}
      wide
      onClose={onClose}
      onSubmit={() => void submit()}
      extraButton={
        onTest !== undefined ? (
          <button
            type="button"
            className={styles.cfTest}
            disabled={!canTest || testing || submitting}
            onClick={() => void handleTest()}
          >
            {testing ? "测试中…" : "测试连接"}
          </button>
        ) : undefined
      }
      trailingButton={
        !isEdit && onSave !== undefined ? (
          <button
            type="button"
            className={styles.cfTest}
            disabled={!canSubmit || submitting}
            onClick={() => void save()}
          >
            {submitting ? "保存中…" : "保存"}
          </button>
        ) : undefined
      }
    >
      {!isEdit && <p className={styles.cfHint}>自定义连接器仅支持在本机电脑中使用</p>}

      <div className={styles.cfOneRow}>
        {/* 名称统一「服务器名称」（显示名，可中文）：编辑态仅改展示名，MCP namespace 创建时已定、
            不可改但不再展示 chip（与创建态弹窗保持完全一致，避免两套观感）。 */}
        <span className={styles.cfLabel}>服务器名称 *</span>
        <input
          className={styles.cfInput}
          style={{ flex: "0 0 50%" }}
          value={nameDraft}
          placeholder={isEdit ? "实例显示名称" : "请输入（支持中文）"}
          onChange={(e) => setNameDraft(e.target.value)}
        />
        <span className={styles.cfLabel} style={{ marginLeft: 16 }}>传输类型</span>
        <Segmented
          options={["STDIO", "HTTP"]}
          value={transportSel === "http" ? "HTTP" : "STDIO"}
          onChange={(v) => {
            const t: TransportSel = v === "HTTP" ? "http" : "stdio";
            setTransportSel(t);
            // JSON 文本随传输类型切换联动（用新类型 + 当前字段值生成）
            setJsonText(templateFor(t));
          }}
        />
      </div>
      {transportInvalid && (
        <p className={styles.cfErr}>仅允许 [A-Za-z0-9_-] 且不超过 32 字符（DSH MCP namespace 规则）</p>
      )}

      <div className={styles.cfTabbar}>
        <button
          type="button"
          className={mode === "fields" ? `${styles.cfTab} ${styles.cfTabOn}` : styles.cfTab}
          onClick={() => switchMode("fields")}
        >
          <span className={styles.cfTabDot} style={{ background: "#22d3ee" }} />
          字段
        </button>
        <button
          type="button"
          className={mode === "json" ? `${styles.cfTab} ${styles.cfTabOn}` : styles.cfTab}
          onClick={() => switchMode("json")}
        >
          <span className={styles.cfTabDot} style={{ background: "#0ea5e9" }} />
          JSON
        </button>
      </div>

      {mode === "fields" ? (
        isHttp ? (
          <>
            <div className={styles.cfLabel}>服务器 URL *</div>
            <input
              className={styles.cfInput}
              value={url}
              placeholder="https://mcp.example.com/mcp"
              onChange={(e) => {
                setUrl(e.target.value);
              }}
            />
            <div className={styles.cfHead}>
              <div className={styles.cfLabel}>自定义 Headers</div>
              <button
                type="button"
                className={styles.cfAddInline}
                onClick={() => {
                  setHeaderRows((rows) => [...rows, emptyKv()]);
                  }}
              >
                ＋ 添加
              </button>
            </div>
            {headerRows.map((r, i) => (
              <div key={i} className={styles.cfLine}>
                <input
                  className={styles.cfInput}
                  placeholder="Header 名称"
                  value={r.k}
                  onChange={(e) => {
                    setHeaderRows((rows) => rows.map((x, j) => (j === i ? { ...x, k: e.target.value } : x)));
                      }}
                />
                <input
                  className={styles.cfInput}
                  placeholder="Header 值"
                  value={r.v}
                  onChange={(e) => {
                    setHeaderRows((rows) => rows.map((x, j) => (j === i ? { ...x, v: e.target.value } : x)));
                      }}
                />
                <button
                  type="button"
                  className={styles.cfDel}
                  title="删除"
                  onClick={() => {
                    setHeaderRows((rows) => rows.filter((_, j) => j !== i));
                      }}
                >
                  ✕
                </button>
              </div>
            ))}
          </>
        ) : (
          <>
            <div className={styles.cfLabel}>命令 *</div>
            <input
              className={styles.cfInput}
              value={command}
              placeholder="请输入命令，如 python、node 或 ./script.sh"
              onChange={(e) => {
                setCommand(e.target.value);
              }}
            />
            <div className={styles.cfHead}>
              <div className={styles.cfLabel}>参数</div>
              <button
                type="button"
                className={styles.cfAddInline}
                onClick={() => {
                  setArgsRows((rows) => [...rows, ""]);
                  }}
              >
                ＋ 添加
              </button>
            </div>
            {argsRows.map((a, i) => (
              <div key={i} className={styles.cfLine}>
                <input
                  className={styles.cfInput}
                  placeholder="请输入参数"
                  value={a}
                  onChange={(e) => {
                    setArgsRows((rows) => rows.map((x, j) => (j === i ? e.target.value : x)));
                      }}
                />
                <button
                  type="button"
                  className={styles.cfDel}
                  title="删除"
                  onClick={() => {
                    setArgsRows((rows) => rows.filter((_, j) => j !== i));
                      }}
                >
                  ✕
                </button>
              </div>
            ))}
            <div className={styles.cfHead}>
              <div className={styles.cfLabel}>环境变量</div>
              <button
                type="button"
                className={styles.cfAddInline}
                onClick={() => {
                  setEnvRows((rows) => [...rows, emptyKv()]);
                  }}
              >
                ＋ 添加
              </button>
            </div>
            {envRows.map((r, i) => (
              <div key={i} className={styles.cfLine}>
                <input
                  className={styles.cfInput}
                  placeholder="变量名称"
                  value={r.k}
                  onChange={(e) => {
                    setEnvRows((rows) => rows.map((x, j) => (j === i ? { ...x, k: e.target.value } : x)));
                      }}
                />
                <input
                  className={styles.cfInput}
                  placeholder="变量值"
                  value={r.v}
                  onChange={(e) => {
                    setEnvRows((rows) => rows.map((x, j) => (j === i ? { ...x, v: e.target.value } : x)));
                      }}
                />
                <button
                  type="button"
                  className={styles.cfDel}
                  title="删除"
                  onClick={() => {
                    setEnvRows((rows) => rows.filter((_, j) => j !== i));
                      }}
                >
                  ✕
                </button>
              </div>
            ))}
          </>
        )
      ) : (
        <>
          <div className={styles.cfLabel}>JSON 配置</div>
          <textarea
            className={`${styles.cfInput} ${styles.cfTextarea} ${styles.cfJson}`}
            value={jsonText}
            placeholder={JSON_PLACEHOLDER}
            spellCheck={false}
            onChange={(e) => setJsonText(e.target.value)}
          />
          {jsonText.trim() !== "" && parsedJson.err !== undefined && parsedJson.err !== "" && (
            <p className={styles.cfErr}>{parsedJson.err}</p>
          )}
          <p className={styles.cfHint}>
            type 支持 stdio / http（streamable-http）；disabled 字段可忽略，实例的启用 / 停用在连接器详情页管理。
          </p>
        </>
      )}

      {testMsg !== null && (
        <p className={styles.cfTestMsg} data-ok={testMsg.ok ? "1" : "0"}>
          {testMsg.ok ? "✓ " : "✕ "}
          {testMsg.message}
        </p>
      )}
    </MarketCreateDialog>
  );
}
