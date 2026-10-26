import { useMemo, useState } from "react";
import type { ConnectorProfile } from "@dasep-ai/common";
import MarketCreateDialog from "./MarketCreateDialog";
import type { CreatedConn } from "./market.data";
import styles from "../../styles/market.module.scss";

const SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,32}$/;

/**
 * 创建连接器实例表单。
 *
 * 连接器 = 用户客户端直连三方（MCP server）：先在「连接器」tab 点卡片 → 详情 → 「接入」，
 * 打开本表单。表单按所选类型（dasep_connector_profile）的传输形态与模板出字段：
 * - serverName（MCP namespace，`[A-Za-z0-9_-]{1,32}`，作用域内唯一；工具名前缀 mcp__server__tool）；
 * - stdio：本地命令（预填 profile.command）+ 环境变量（可选 JSON，env）；
 * - streamable-http：端点 URL（预填 profile.url）+ 请求头（可选 JSON，headers）。
 * 提交走 dasep-connectors/create：入 dasep_connector_instance 库；「启用」在详情页完成。
 */
export default function ConnectorCreate({
  profiles,
  onSubmit,
  onClose,
}: {
  /** 连接器类型目录（dasep_connector_profile，来自 DB）。 */
  profiles: ConnectorProfile[];
  onSubmit: (value: CreatedConn) => Promise<void>;
  onClose: () => void;
}) {
  const [profileCode, setProfileCode] = useState<string>(profiles[0]?.code ?? "");
  const [serverName, setServerName] = useState("");
  const [name, setName] = useState("");
  const [command, setCommand] = useState("");
  const [env, setEnv] = useState("");
  const [url, setUrl] = useState("");
  const [headers, setHeaders] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const profile = useMemo(
    () => profiles.find((p) => p.code === profileCode) ?? null,
    [profiles, profileCode],
  );

  const isHttp = profile?.transport === "streamable-http";
  const defaultCmd = isHttp ? profile?.url ?? "" : profile?.command ?? "";

  const canSubmit =
    profile !== null &&
    serverName.trim() !== "" &&
    SERVER_NAME_RE.test(serverName.trim()) &&
    (isHttp ? url.trim() !== "" : command.trim() !== "");

  const submit = async () => {
    if (profile === null || !canSubmit || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      let envParsed: Record<string, string> | undefined;
      let headersParsed: Record<string, string> | undefined;
      if (!isHttp && env.trim() !== "") {
        envParsed = JSON.parse(env) as Record<string, string>;
        if (envParsed === null || typeof envParsed !== "object" || Array.isArray(envParsed)) throw new Error("环境变量必须是 JSON 对象");
      }
      if (isHttp && headers.trim() !== "") {
        headersParsed = JSON.parse(headers) as Record<string, string>;
        if (headersParsed === null || typeof headersParsed !== "object" || Array.isArray(headersParsed)) throw new Error("请求头必须是 JSON 对象");
      }
      await onSubmit({
        profileCode: profile.code,
        serverName: serverName.trim(),
        name: name.trim() !== "" ? name.trim() : serverName.trim(),
        transport: profile.transport,
        config: isHttp
          ? { url: url.trim(), ...(headersParsed !== undefined ? { headers: headersParsed } : {}) }
          : { command: command.trim(), ...(envParsed !== undefined ? { env: envParsed } : {}) },
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setSubmitting(false);
    }
  };

  const serverNameValid = serverName.trim() !== "" && SERVER_NAME_RE.test(serverName.trim());

  return (
    <MarketCreateDialog
      title="创建连接器"
      color="#22d3ee"
      submitLabel="创建连接器"
      canSubmit={canSubmit}
      onClose={onClose}
      onSubmit={() => void submit()}
    >
      {profiles.length > 1 && (
        <>
          <div className={styles.cfLabel}>连接器类型</div>
          <select
            className={styles.cfInput}
            value={profileCode}
            onChange={(e) => setProfileCode(e.target.value)}
          >
            {profiles.map((p) => (
              <option key={p.code} value={p.code}>
                {p.name}（{p.transport === "streamable-http" ? "HTTP" : "stdio"}）
              </option>
            ))}
          </select>
        </>
      )}
      {profile !== null && (
        <p className={styles.cfHint}>
          {profile.description}
        </p>
      )}

      <div className={styles.cfLabel}>连接器名（MCP namespace）</div>
      <input
        className={styles.cfInput}
        value={serverName}
        placeholder="mcp-memory 等（字母数字下划线连字符，≤32）"
        onChange={(e) => setServerName(e.target.value)}
      />
      {serverName.trim() !== "" && !serverNameValid && (
        <p className={styles.cfErr}>仅允许 [A-Za-z0-9_-] 且不超过 32 字符（DSH MCP namespace 规则）</p>
      )}

      <div className={styles.cfLabel}>实例名称（可选，默认同连接器名）</div>
      <input
        className={styles.cfInput}
        value={name}
        placeholder="例如：本地记忆（测试）"
        onChange={(e) => setName(e.target.value)}
      />

      {isHttp ? (
        <>
          <div className={styles.cfLabel}>端点 URL</div>
          <input
            className={styles.cfInput}
            value={url}
            placeholder={defaultCmd || "https://api.example.com/mcp"}
            onChange={(e) => setUrl(e.target.value)}
          />
          <div className={styles.cfLabel}>请求头（JSON，可选）</div>
          <textarea
            className={`${styles.cfInput} ${styles.cfTextarea}`}
            value={headers}
            placeholder='{"Authorization":"Bearer sk-…"}'
            onChange={(e) => setHeaders(e.target.value)}
          />
        </>
      ) : (
        <>
          <div className={styles.cfLabel}>本地命令</div>
          <input
            className={styles.cfInput}
            value={command}
            placeholder={defaultCmd || "mcp-server-xxx"}
            onChange={(e) => setCommand(e.target.value)}
          />
          <div className={styles.cfLabel}>环境变量（JSON，可选）</div>
          <textarea
            className={`${styles.cfInput} ${styles.cfTextarea}`}
            value={env}
            placeholder='{"MEMORY_FILE_PATH":"D:/…"}'
            onChange={(e) => setEnv(e.target.value)}
          />
        </>
      )}

      {error !== null && <p className={styles.cfErr}>{error}</p>}
    </MarketCreateDialog>
  );
}
