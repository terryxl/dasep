import { useState } from "react";
import MarketCreateDialog from "./MarketCreateDialog";
import Segmented from "../setting/Segmented";
import type { CreatedConn } from "./market.data";
import styles from "../../styles/market.module.scss";

const TYPES = ["HTTP API", "数据库", "Webhook", "SMTP"];
const AUTHS = ["无", "API Key", "账号密码"];

/** 创建连接器表单。 */
export default function ConnectorCreate({
  onSubmit,
  onClose,
}: {
  onSubmit: (value: CreatedConn) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [type, setType] = useState(TYPES[0]);
  const [endpoint, setEndpoint] = useState("");
  const [auth, setAuth] = useState(AUTHS[0]);
  const [credential, setCredential] = useState("");
  const [testing, setTesting] = useState(false);
  const [tested, setTested] = useState<string | null>(null);

  const canSubmit = name.trim() !== "" && endpoint.trim() !== "";

  const test = () => {
    if (endpoint.trim() === "" || testing) return;
    setTesting(true);
    setTested(null);
    window.setTimeout(() => {
      setTesting(false);
      setTested("连接成功：已与目标建立握手（本地模拟）");
    }, 900);
  };

  return (
    <MarketCreateDialog
      title="创建连接器"
      color="#22d3ee"
      submitLabel="创建连接器"
      canSubmit={canSubmit}
      onClose={onClose}
      onSubmit={() =>
        onSubmit({
          name: name.trim(),
          type,
          endpoint: endpoint.trim(),
          auth,
          credential: credential.trim(),
        })
      }
    >
      <div className={styles.cfLabel}>名称</div>
      <input
        className={styles.cfInput}
        value={name}
        placeholder="例如：外部 API 网关"
        onChange={(e) => setName(e.target.value)}
      />

      <div className={styles.cfRow}>
        <span className={styles.cfLabelRow}>类型</span>
        <Segmented options={TYPES} value={type} onChange={setType} />
      </div>

      <div className={styles.cfLabel}>地址 / 端点</div>
      <input
        className={styles.cfInput}
        value={endpoint}
        placeholder="https://api.example.com 或 host:port"
        onChange={(e) => setEndpoint(e.target.value)}
      />

      <div className={styles.cfRow}>
        <span className={styles.cfLabelRow}>鉴权方式</span>
        <Segmented options={AUTHS} value={auth} onChange={setAuth} />
      </div>

      {auth !== "无" && (
        <>
          <div className={styles.cfLabel}>{auth === "API Key" ? "API Key" : "用户名 / 密码"}</div>
          <input
            className={styles.cfInput}
            type={auth === "账号密码" ? "text" : "password"}
            value={credential}
            placeholder={auth === "API Key" ? "sk-…" : "用户名:密码"}
            onChange={(e) => setCredential(e.target.value)}
          />
        </>
      )}

      <div className={styles.cfRow}>
        <span className={styles.cfLabelRow}>连通性</span>
        <button
          type="button"
          className={styles.cfTest}
          disabled={endpoint.trim() === "" || testing}
          onClick={test}
        >
          {testing ? "测试中…" : "测试连接"}
        </button>
      </div>
      {tested && <div className={styles.cfHint}>{tested}</div>}
    </MarketCreateDialog>
  );
}