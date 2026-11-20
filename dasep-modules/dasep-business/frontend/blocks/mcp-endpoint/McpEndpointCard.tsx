/**
 * **MCP 出口卡片**（共用件）：端点 + Bearer token + 状态 + 可选工具数。
 *
 * 为什么抽出来：这张卡原本只画在「设置 · 契约生成」页，而用户在「系统接入」页
 * （登记系统 / 生成工具的唯一入口）看不到"这个系统已经能从 /mcp 被调"，
 * 于是要么去翻文档，要么以为出口没开。
 * 复制两份文案必然漂（一处改了另一处忘），所以做成一个组件、两处引用。
 *
 * ★ 口径与后端一致：端点 = 页面同源 + `/mcp`（端口随宿主 webserver，不写死）；
 *   token 由后端签发落 `~/.dasep/mcp/token.json`（0600），**只读**——
 *   轮换不是本卡的事（会同时废掉所有客户端）。
 */

import { useEffect, useState } from "react";
import { createDshRpc } from "@dasep-ai/common";
import styles from "./mcp-endpoint-card.module.scss";

/** 与 backend/src/business-rpc.ts 的 BUSINESS_METHODS 同源（模块内约定，不跨包共享）。 */
const MCP_OUTBOUND = "dasep-business/business/mcpOutbound";

interface McpOutboundInfo {
  ready: boolean;
  /** 路由前缀（`/mcp`）；完整地址 = 当前页面 origin + 它。 */
  path: string;
  /** 外部 MCP 客户端用的 Bearer 凭证。 */
  token: string;
  tokenGeneratedAt?: string;
}

export interface McpEndpointCardProps {
 /** 卡片标题（缺省「MCP 出口」）。 */
  title?: string;
  /**
   * 该系统的工具数（来自部署清单 ops；不传 = 不显示这一行）。
   * 由调用方按自己手里的数据给，避免这里再发一次请求。
   */
  toolCount?: number;
  /** 是否显示「出口的安全口径」那段说明（系统接入页用紧凑版可关掉）。 */
  showPolicy?: boolean;
}

export default function McpEndpointCard({ title = "MCP 出口", toolCount, showPolicy = true }: McpEndpointCardProps) {
  /** `undefined` = 读取中；`null` = 读失败（不显示端点，避免给错信息）。 */
  const [mcp, setMcp] = useState<McpOutboundInfo | null | undefined>(undefined);
  const [tokenShown, setTokenShown] = useState(false);
  const [copied, setCopied] = useState<"" | "endpoint" | "token">("");

  useEffect(() => {
    let alive = true;
    void createDshRpc()
      .call<McpOutboundInfo>(MCP_OUTBOUND)
      .then((res) => {
        if (alive) setMcp(res);
      })
      .catch(() => {
        if (alive) setMcp(null);
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (copied === "") return;
    const timer = setTimeout(() => setCopied(""), 1600);
    return () => clearTimeout(timer);
  }, [copied]);

  const endpoint = mcp === undefined || mcp === null ? undefined : `${window.location.origin}${mcp.path}`;

  const copy = async (kind: "endpoint" | "token", text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(kind);
    } catch {
      setCopied("");
    }
  };

  return (
    <div className={styles.card}>
      <div className={styles.gt}>{title}</div>

      <div className={styles.row}>
        <div className={styles.rowMain}>
          <div className={styles.lb}>端点（Streamable HTTP）</div>
          <div className={styles.ds}>
            外部 MCP 客户端（Claude Code / Inspector 等）填这个地址，并在请求头带
            `Authorization: Bearer {`<token>`}`。与网页同源、只监听本机回环。
          </div>
        </div>
        <div className={styles.val}>
          {endpoint === undefined ? (
            <span className={styles.hint}>{mcp === null ? "未就绪（见应用日志）" : "读取中…"}</span>
          ) : (
            <>
              <input
                className={styles.input}
                readOnly
                value={endpoint}
                aria-label="MCP 端点"
                onFocus={(e) => e.currentTarget.select()}
              />
              <button type="button" className={styles.btn} onClick={() => void copy("endpoint", endpoint)}>
                {copied === "endpoint" ? "已复制" : "复制"}
              </button>
            </>
          )}
        </div>
      </div>

      <div className={styles.row}>
        <div className={styles.rowMain}>
          <div className={styles.lb}>Bearer token</div>
          <div className={styles.ds}>
            本机签发（`~/.dasep/mcp/token.json`，0600），与网页登录互不影响；这里只读，
            不提供重置（轮换会让所有客户端同时失效）。
          </div>
        </div>
        <div className={styles.val}>
          {mcp === undefined || mcp === null ? (
            <span className={styles.hint}>—</span>
          ) : (
            <>
              <input
                className={styles.input}
                style={{ fontFamily: "ui-monospace, monospace" }}
                readOnly
                value={tokenShown ? mcp.token : `${mcp.token.slice(0, 6)}${"•".repeat(Math.max(0, mcp.token.length - 6))}`}
                aria-label="MCP token"
                onFocus={(e) => e.currentTarget.select()}
              />
              <button type="button" className={styles.btn} onClick={() => setTokenShown((v) => !v)}>
                {tokenShown ? "隐藏" : "显示"}
              </button>
              <button type="button" className={styles.btn} onClick={() => void copy("token", mcp.token)}>
                {copied === "token" ? "已复制" : "复制"}
              </button>
            </>
          )}
        </div>
      </div>

      {toolCount !== undefined && (
        <div className={styles.row}>
          <div className={styles.rowMain}>
            <div className={styles.lb}>已暴露的工具</div>
            <div className={styles.ds}>
              `tools/list` 里能看到该系统的 {toolCount} 个工具（读接口直接执行，写接口一律走审批）。
              数字来自部署清单，改了契约要重新「生成工具」才会变。
            </div>
          </div>
          <div className={styles.val}>
            <span className={styles.num}>{toolCount}</span>
          </div>
        </div>
      )}

      {showPolicy && (
        <div className={styles.row}>
          <div className={styles.rowMain}>
            <div className={styles.lb}>出口的安全口径</div>
            <div className={styles.ds}>
              读接口直接执行；写接口（新增 / 修改 / 删除）一律走审批——与页面上点按钮、对话里让助手改，
              是同一份授权 + 同一份审批策略，也是同一个执行内核。审批未过时只拿到「已提交审核 + 单号」，
              绝不会在审批前把请求发到业务系统。
            </div>
          </div>
          <div className={styles.val}>
            <span className={styles.hint}>{mcp?.ready === true ? "运行中" : "—"}</span>
          </div>
        </div>
      )}
    </div>
  );
}
