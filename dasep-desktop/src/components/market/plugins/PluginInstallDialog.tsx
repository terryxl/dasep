/**
 * 「安装插件」弹窗（市场「插件」tab 右上角「＋ 新加」→ 安装插件，S28）。
 *
 * 结构与行为对齐 DSH 桌面版插件管理（PluginManagerPage 的 InstallDialog），**样式沿用 dasep 市场页令牌**
 * （cd-panel / cf-input / gbtn 等），不改写壳层视觉。
 *
 * 关键点（与 DSH 一致）：
 *  - 只有一颗「安装」按钮：点击后先 inspect 预览（按钮显示「正在检查…」），通过再 installBundle
 *    （按钮显示「正在安装…」）；不再另设「检查」按钮。
 *  - 成功页：绿勾 hero +「已安装」+ 包描述卡（名称/版本/简介）+「查看安装详情」折叠 pnpm 日志 +
 *    「立即启用」（未启用时）或「完成」（已启用）。
 *  - 失败页：红色警示 hero +「安装失败」+ 原因 +「查看安装详情」展开日志。
 *  - 示例 / 安装方式：可折叠「安装方式」区，按条列出支持的来源（npm 包名、命令、本地路径、git、tarball），
 *    每条带示例与「填入」按钮。
 *  - 文案一律用 dasep，不使用 DSH。
 *
 * 安装 / 加载 / 启用全走 DSH 内置闭环（manifest 变更 + HMR 热重载），本弹窗只透传与展示。
 *
 * 懒加载：由 Market.tsx 以 `React.lazy` 引入。
 */
import { useState } from "react";
import { Overlay, ICONS, toast, createRpcClient } from "@dasep-ai/component";
import { extractPluginSpec } from "@dasep-ai/common";
import type { PluginChangeResult, PluginSpecInspection } from "@dasep-ai/common";
import styles from "../../../styles/market.module.scss";

const PLUGIN_COLOR = "#10b981";

/** 市场列表刷新事件名（与模块侧 plugin.rpc.ts 的 MARKET_REFRESH_EVENT 对齐，壳 Market.tsx 统一监听）。 */
const MARKET_REFRESH_EVENT = "dasep:market-refresh";

/** 安装 / 启用成功后通知市场页重拉插件列表（模块 tab 与降级面板都监听该事件）。 */
function notifyMarketRefresh(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent<string | undefined>(MARKET_REFRESH_EVENT, { detail: "plugin" }));
  }
}

/** 归一化后的安装目标（命令文本 → spec；裸 spec 原样）。 */
function normalize(raw: string): string {
  return extractPluginSpec(raw).spec;
}

/** 支持的来源类型：每条都是一种可被 dasep 识别的安装方式。 */
interface InstallMethod {
  readonly key: string;
  readonly title: string;
  readonly hint: string;
  readonly example: string;
}

const INSTALL_METHODS: readonly InstallMethod[] = [
  {
    key: "name",
    title: "npm 包名",
    hint: "直接填 npm 上的插件包名，可带作用域与版本。",
    example: "lodash",
  },
  {
    key: "scoped",
    title: "带作用域 / 版本",
    hint: "形如 @scope/name，需要固定版本时追加 @x.y.z。",
    example: "@scope/plugin@1.2.3",
  },
  {
    key: "command",
    title: "npm / pnpm / yarn 命令",
    hint: "直接粘贴复制来的安装命令，dasep 自动提取包名。",
    example: "pnpm add @scope/plugin",
  },
  {
    key: "path",
    title: "本地路径",
    hint: "已下载到本机的插件目录（绝对路径或相对路径）。",
    example: "/abs/path/to/plugin",
  },
  {
    key: "git",
    title: "git 仓库",
    hint: "GitHub 简写或完整 git / hosted 仓库地址。",
    example: "github:owner/repo",
  },
  {
    key: "tarball",
    title: "tarball 链接",
    hint: "指向 .tgz 的 http(s) 直链。",
    example: "https://example.com/plugin-1.0.0.tgz",
  },
];

type Phase = "input" | "checking" | "installing" | "done" | "failed";

export default function PluginInstallDialog({ onClose }: { onClose: () => void }) {
  const client = useState(() => createRpcClient())[0];
  const [spec, setSpec] = useState("");
  const [phase, setPhase] = useState<Phase>("input");
  const [inspection, setInspection] = useState<PluginSpecInspection | null>(null);
  const [result, setResult] = useState<PluginChangeResult | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [methodsOpen, setMethodsOpen] = useState(false);
  const [enabling, setEnabling] = useState(false);
  const [enabledNow, setEnabledNow] = useState(false);

  const trimmed = spec.trim();
  const target = normalize(spec);
  const isCommand = target !== trimmed && target !== "";
  const busy = phase === "checking" || phase === "installing";

  const goInstall = async () => {
    if (target === "" || busy) return;
    setInstallError(null);
    setResult(null);
    setInspection(null);
    setEnabledNow(false);
    setDetailsOpen(false);

    // 第一步：inspect 预览（按钮显示「正在检查…」）。
    setPhase("checking");
    let accepted: PluginSpecInspection;
    try {
      accepted = await client.inspectPlugin(target);
    } catch (e) {
      setInstallError(e instanceof Error ? e.message : String(e));
      setPhase("failed");
      return;
    }
    if (accepted.status === "refused") {
      setInspection(accepted);
      setInstallError(`${accepted.problem}${accepted.reason ? ` — ${accepted.reason}` : ""}`);
      setPhase("failed");
      return;
    }
    setInspection(accepted);

    // 第二步：installBundle（按钮显示「正在安装…」）。
    setPhase("installing");
    try {
      const { result: r } = await client.installPlugin(target);
      setResult(r);
      if (r.error !== undefined) {
        setInstallError(r.error.code + (r.error.diagnostic !== undefined ? ` — ${r.error.diagnostic}` : ""));
        setPhase("failed");
      } else {
        setPhase("done");
        setEnabledNow(r.enabled === true);
        notifyMarketRefresh();
        toast(r.bundle !== undefined ? `插件「${r.bundle}」安装${r.enabled === false ? "" : "并启用"}成功` : "安装成功", { kind: "success" });
      }
    } catch (e) {
      setInstallError(e instanceof Error ? e.message : String(e));
      setPhase("failed");
    }
  };

  const enableNow = async () => {
    if (result?.bundle === undefined || enabling) return;
    setEnabling(true);
    try {
      const r = await client.setPluginBundleEnabled(result.bundle, true);
      if (r.error !== undefined) {
        toast(`启用失败：${r.error.code}`, { kind: "error" });
      } else {
        setEnabledNow(true);
        notifyMarketRefresh();
        toast(`插件「${result.bundle}」已启用`, { kind: "success" });
      }
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), { kind: "error" });
    } finally {
      setEnabling(false);
    }
  };

  const resultText = (): string => {
    const r = result;
    if (r === null) return "";
    if (r.packageResult !== undefined) return r.packageResult.output;
    if (r.error !== undefined) return r.error.diagnostic ?? r.error.code;
    return JSON.stringify(r, null, 2);
  };

  // ---- 输入屏（input / checking / installing）：spec + 安装方式 + 单一安装按钮 ----
  if (phase === "input" || phase === "checking" || phase === "installing") {
    return (
      <Overlay onBackdropClick={busy ? undefined : onClose}>
        <div className={`${styles.cdPanel} ${styles.cdPanelPlugin}`} role="dialog" aria-modal="true" aria-label="安装插件">
          <div className={styles.cdHead}>
            <span className={styles.cdDot} style={{ background: PLUGIN_COLOR }} />
            <span className={styles.cdTitle}>安装插件</span>
            <button className={styles.cdClose} type="button" aria-label="关闭" disabled={busy} onClick={onClose}>
              {ICONS["x"]}
            </button>
          </div>

          <div className={styles.cdBody}>
            <p className={styles.modalHint}>输入插件的包名、GitHub 仓库地址或本地目录路径。</p>
            <div className={styles.cfLabel}>安装来源</div>
            <input
              className={styles.cfInput}
              type="text"
              value={spec}
              disabled={busy}
              placeholder="粘贴安装命令 / 包名 / @scope/name@version / 本地绝对路径"
              onChange={(e) => setSpec(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !busy) void goInstall();
              }}
            />

            {isCommand && target !== "" && (
              <div className={styles.previewLine} style={{ marginTop: 8 }}>
                <span className={styles.previewKey}>将安装</span>
                <span className={styles.previewVal}>{target}</span>
              </div>
            )}

            {/* 安装方式：可折叠，按条列出 dasep 支持的来源；展开时占满剩余空间、列表内滚 */}
            <div className={styles.installGuide} data-open={methodsOpen}>
              <button
                type="button"
                className={styles.guideToggle}
                aria-expanded={methodsOpen}
                onClick={() => setMethodsOpen((v) => !v)}
              >
                <span className={styles.guideChevron} data-open={methodsOpen}>{ICONS["chevron"] ?? "▾"}</span>
                <span>{methodsOpen ? "收起安装方式" : "查看支持的安装方式"}</span>
              </button>
              {methodsOpen && (
                <ol className={styles.guideList}>
                  {INSTALL_METHODS.map((m) => (
                    <li key={m.key} className={styles.guideItem}>
                      <div className={styles.guideMain}>
                        <span className={styles.guideTitle}>{m.title}</span>
                        <span className={styles.guideHint}>{m.hint}</span>
                        <span className={styles.guideExample}>
                          <span className={styles.guideExampleLabel}>示例</span>
                          <code>{m.example}</code>
                        </span>
                      </div>
                      <button
                        type="button"
                        className={styles.guideFill}
                        disabled={busy}
                        onClick={() => setSpec(m.example)}
                      >
                        填入
                      </button>
                    </li>
                  ))}
                </ol>
              )}
            </div>

            {/* 来源安全提示（与 DSH 桌面版对齐，文案去 DSH 化） */}
            <div className={styles.installNotice}>
              <span className={styles.installNoticeIcon} aria-hidden="true">{ICONS["info"]}</span>
              <div className={styles.installNoticeBody}>
                <p>请确认插件来源可信。插件在本机以你的权限运行，来源不明的插件可能损坏 dasep，或读取和泄露你的数据。</p>
                <p>按需安装的官方插件会随 dasep 版本提供更新；其他来源的插件请先斟酌，再安装新版。</p>
              </div>
            </div>
          </div>

          <div className={styles.cdFoot}>
            <button
              type="button"
              className={`${styles.gbtn} ${styles.gbtnPrimary} ${styles.gbtnWide}`}
              disabled={target === "" || busy}
              aria-busy={busy}
              onClick={() => void goInstall()}
            >
              {phase === "checking" ? "正在检查…" : phase === "installing" ? "正在安装…" : "安装"}
            </button>
          </div>
        </div>
      </Overlay>
    );
  }
  // ---- 结果屏（done / failed）：绿勾 / 警示 hero + 包描述卡 + 详情 + 操作 ----
  const isDone = phase === "done";
  const subjectName =
    inspection?.status === "accepted" ? (inspection.name ?? target) : result?.bundle ?? result?.target ?? target;
  const subjectDesc = inspection?.status === "accepted" ? inspection.description : undefined;
  const subjectVersion = inspection?.status === "accepted" ? inspection.version : undefined;

  return (
    <Overlay onBackdropClick={onClose}>
      <div className={`${styles.cdPanel} ${styles.cdPanelPlugin}`} role="dialog" aria-modal="true" aria-label={isDone ? "安装成功" : "安装失败"}>
        <div className={styles.cdHead}>
          <span className={styles.cdDot} style={{ background: isDone ? PLUGIN_COLOR : "var(--danger, #ff6b6b)" }} />
          <span className={styles.cdTitle}>{isDone ? "安装成功" : "安装失败"}</span>
          <button className={styles.cdClose} type="button" aria-label="关闭" onClick={onClose}>
            {ICONS["x"]}
          </button>
        </div>

        <div className={styles.cdBody}>
          <div className={styles.wizardHero}>
            <span className={styles.wizardIcon} data-state={isDone ? "done" : "error"} aria-hidden="true">
              {isDone ? ICONS["check"] : ICONS["alert"]}
            </span>
            <h2 className={styles.wizardTitle} role={isDone ? "status" : "alert"}>
              {isDone ? "已安装" : "安装失败"}
            </h2>
            {isDone && subjectDesc === undefined && (
              <p className={styles.wizardSub}>插件已加入 dasep 并加载完成。</p>
            )}
            {!isDone && installError !== null && (
              <p className={styles.wizardSub}>{installError}</p>
            )}
          </div>

          {/* 包描述卡（成功 / 失败都展示实际指向的包） */}
          {subjectName !== "" && (
            <div className={styles.subjectCard}>
              <p className={styles.subjectName}>{subjectName}</p>
              {subjectDesc !== undefined && subjectDesc !== "" && (
                <p className={styles.subjectDesc}>{subjectDesc}</p>
              )}
              {subjectVersion !== undefined && (
                <p className={styles.subjectMeta}>版本 v{subjectVersion}</p>
              )}
            </div>
          )}

          {/* 失败：脚本审批提示 */}
          {!isDone && result?.pendingBuilds !== undefined && result.pendingBuilds.length > 0 && (
            <div className={styles.previewBox}>
              <div className={styles.previewLine}>
                <span className={styles.previewKey}>脚本审批</span>
                <span className={styles.previewVal}>
                  以下包的构建脚本待 pnpm 审批（在 profile pnpm 设置中允许后重试）：
                  {result.pendingBuilds.join("、")}
                </span>
              </div>
            </div>
          )}

          {/* 详情折叠（pnpm 日志） */}
          {result !== null && (resultText() !== "" || result.warnings !== undefined) && (
            <div className={styles.wizardFoot}>
              <button
                type="button"
                className={styles.detailsToggle}
                aria-expanded={detailsOpen}
                onClick={() => setDetailsOpen((v) => !v)}
              >
                <span>{detailsOpen ? "隐藏安装详情" : "查看安装详情"}</span>
                <span className={styles.detailsChevron} data-open={detailsOpen}>{ICONS["down"]}</span>
              </button>
            </div>
          )}
          {detailsOpen && result !== null && (
            <pre className={styles.installLog}>
              {resultText()}
              {result?.warnings !== undefined && result.warnings.length > 0
                ? `\n\n警告：\n${result.warnings.join("\n")}`
                : ""}
              {result?.packageResult?.truncated === true && result?.packageResult?.logPath !== undefined
                ? `\n（日志已截断，完整记录：${result.packageResult.logPath}）`
                : ""}
            </pre>
          )}
        </div>

        <div className={styles.cdFoot}>
          {isDone ? (
            enabledNow ? (
              <button type="button" className={`${styles.gbtn} ${styles.gbtnPrimary} ${styles.gbtnWide}`} onClick={onClose}>
                完成
              </button>
            ) : (
              <button
                type="button"
                className={`${styles.gbtn} ${styles.gbtnPrimary} ${styles.gbtnWide}`}
                disabled={enabling || result?.bundle === undefined}
                aria-busy={enabling}
                onClick={() => void enableNow()}
              >
                {enabling ? "启用中…" : "立即启用"}
              </button>
            )
          ) : (
            <>
              <button type="button" className={styles.gbtn} onClick={() => { setPhase("input"); setSpec(""); setInspection(null); setResult(null); setInstallError(null); }}>
                返回修改
              </button>
              <button type="button" className={`${styles.gbtn} ${styles.gbtnPrimary}`} disabled={busy} onClick={() => void goInstall()}>
                重试
              </button>
            </>
          )}
        </div>
      </div>
    </Overlay>
  );
}
