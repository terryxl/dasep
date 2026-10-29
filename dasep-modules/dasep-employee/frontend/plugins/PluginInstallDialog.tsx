/**
 * 「安装插件」弹窗（市场「插件」tab 右上角「＋ 新加」→ 安装插件，S28）。
 *
 * 流程：输入安装 spec 或**复制来的安装命令**（npm/pnpm/yarn install/add、dsh plugin add/update）
 * → 归一化提取 spec（extractPluginSpec，对齐 DSH Plugin Hub 自定义安装的宽容输入）→
 * 「检查」走 DSH pluginManager.inspect 预览（名称/版本/是否 bundle）→「安装」走
 * installBundle（await 到 settle，ChangeResult.packageResult.output 即完整 pnpm 日志）。
 * 安装 / 加载 / 启用全走 DSH 内置闭环（manifest 变更 + HMR 热重载），本弹窗只透传与展示。
 *
 * 懒加载：由 Market.tsx 以 `React.lazy` 引入。样式复用市场页表单弹层令牌（cd-panel/cf-input）。
 */
import {  useState } from "react";
import { Overlay, ICONS, toast } from "@dasep-ai/component";
import { createDshRpc, extractPluginSpec, type PluginChangeResult, type PluginSpecInspection } from "@dasep-ai/common";

import { PLUGIN_METHODS, requestMarketRefresh } from "./plugin.rpc";
import styles from "../market/market.module.scss";

const PLUGIN_COLOR = "#10b981";

/** 归一化后的安装目标（命令文本 → spec；裸 spec 原样）。 */
function normalize(raw: string): string {
  return extractPluginSpec(raw).spec;
}

export default function PluginInstallDialog({ onClose }: { onClose: () => void }) {
  const [spec, setSpec] = useState("");
  const [inspection, setInspection] = useState<PluginSpecInspection | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [result, setResult] = useState<PluginChangeResult | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);

  const trimmed = spec.trim();
  const target = normalize(spec);
  const isCommand = target !== trimmed;

  const doInspect = async () => {
    if (target === "") return;
    setInspecting(true);
    setInspection(null);
    setInstallError(null);
    try {
      setInspection(await createDshRpc().call<PluginSpecInspection>(PLUGIN_METHODS.inspect, { args: { spec: target } }));
    } catch (e) {
      setInstallError(e instanceof Error ? e.message : String(e));
    } finally {
      setInspecting(false);
    }
  };

  const doInstall = async () => {
    if (target === "" || installing) return;
    setInstalling(true);
    setResult(null);
    setInstallError(null);
    try {
      const r = await createDshRpc().call<PluginChangeResult>(PLUGIN_METHODS.install, { args: { spec: target } });
      setResult(r);
      if (r.error !== undefined) {
        setInstallError(r.error.code + (r.error.diagnostic !== undefined ? ` — ${r.error.diagnostic}` : ""));
      } else {
        toast(r.bundle !== undefined ? `插件「${r.bundle}」安装${r.enabled === false ? "" : "并启用"}成功` : "安装成功");
        requestMarketRefresh();
      }
    } catch (e) {
      setInstallError(e instanceof Error ? e.message : String(e));
    } finally {
      setInstalling(false);
    }
  };

  const resultText = (): string => {
    const r = result;
    if (r === null) return "";
    if (r.packageResult !== undefined) return r.packageResult.output;
    if (r.error !== undefined) return r.error.diagnostic ?? r.error.code;
    return JSON.stringify(r, null, 2);
  };

  const installingNow = installing;
  return (
    <Overlay onBackdropClick={installingNow ? undefined : onClose}>
      <div className={`${styles.cdPanel} ${styles.cdPanelPlugin}`} role="dialog" aria-modal="true" aria-label="安装插件">
        <div className={styles.cdHead}>
          <span className={styles.cdDot} style={{ background: PLUGIN_COLOR }} />
          <span className={styles.cdTitle}>安装插件</span>
          <button className={styles.cdClose} type="button" aria-label="关闭" disabled={installingNow} onClick={onClose}>
            {ICONS["x"]}
          </button>
        </div>

        <div className={styles.cdBody}>
          <div className={styles.cfLine}>
            <label className={styles.cfLabel}>安装来源</label>
            <input
              className={styles.cfInput}
              type="text"
              value={spec}
              placeholder="粘贴安装命令 / 包名 / @scope/name@version / 本地绝对路径"
              onChange={(e) => setSpec(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void doInspect();
              }}
            />
          </div>
          <div className={styles.modalHint}>
            支持 npm / pnpm / yarn 安装命令（如 <code>npm install lodash</code>、
            <code> pnpm add @scope/pkg</code>）、DSH 命令（如{" "}
            <code>dsh plugin --profile web add github:owner/repo</code>），或直接输入裸 spec：
            npm 包名、本地绝对路径、git / tarball 地址。安装 / 加载 / 启用由 DSH 插件管理闭环完成
            （pnpm → manifest → 热重载）。
          </div>

          {isCommand && target !== "" && (
            <div className={styles.previewLine} style={{ marginBottom: 8 }}>
              <span className={styles.previewKey}>将安装</span>
              <span className={styles.previewVal}>{target}</span>
            </div>
          )}

          <div className={styles.cfLine}>
            <button
              type="button"
              className={styles.gbtn}
              disabled={target === "" || inspecting || installingNow}
              onClick={() => void doInspect()}
            >
              {inspecting ? "检查中…" : "检查"}
            </button>
            <button
              type="button"
              className={`${styles.gbtn} ${styles.gbtnPrimary}`}
              disabled={target === "" || installingNow}
              onClick={() => void doInstall()}
            >
              {installingNow ? "安装中…" : "安装"}
            </button>
          </div>

          {inspection !== null && (
            <div className={styles.previewBox}>
              {inspection.status === "accepted" ? (
                <>
                  <div className={styles.previewLine}>
                    <span className={styles.previewKey}>名称</span>
                    <span className={styles.previewVal}>{inspection.name ?? "（由安装后确认）"}</span>
                    {inspection.version !== undefined && <span className={styles.previewSub}>v{inspection.version}</span>}
                  </div>
                  {inspection.description !== undefined && (
                    <div className={styles.previewLine}>
                      <span className={styles.previewKey}>描述</span>
                      <span className={styles.previewVal}>{inspection.description}</span>
                    </div>
                  )}
                  <div className={styles.previewLine}>
                    <span className={styles.previewKey}>类型</span>
                    <span className={styles.previewVal}>
                      {inspection.bundle === true ? (
                        <span className={`${styles.st} ${styles.stOk}`}>DSH 插件 bundle</span>
                      ) : inspection.bundle === false ? (
                        <span className={`${styles.st} ${styles.stWarn}`}>非 bundle 包（可能无法作为插件启用）</span>
                      ) : (
                        <span className={`${styles.st} ${styles.stOff}`}>形态待安装确认</span>
                      )}
                      <span className={styles.previewSub}>spec 形态：{inspection.kind}</span>
                    </span>
                  </div>
                </>
              ) : (
                <div className={styles.previewLine}>
                  <span className={styles.previewKey}>检查未通过</span>
                  <span className={styles.previewVal}>
                    <span className={`${styles.st} ${styles.stFail}`}>{inspection.problem}</span>
                    <span className={styles.previewSub}>{inspection.reason}</span>
                  </span>
                </div>
              )}
            </div>
          )}

          {(result !== null || installError !== null) && (
            <div className={styles.previewBox}>
              <div className={styles.previewLine}>
                <span className={styles.previewKey}>结果</span>
                <span className={styles.previewVal}>
                  {result !== null && result.error === undefined ? (
                    <span className={`${styles.st} ${styles.stOk}`}>
                      成功 · {result.bundle ?? result.target}
                      {result.enabled === false ? "（未启用）" : ""}
                    </span>
                  ) : (
                    <span className={`${styles.st} ${styles.stFail}`}>失败</span>
                  )}
                  {result?.application === "restart-required" && <span className={styles.previewSub}>需重启 DSH 生效</span>}
                </span>
              </div>
              {installError !== null && (
                <div className={styles.previewLine}>
                  <span className={styles.previewKey}>原因</span>
                  <span className={styles.previewVal}>{installError}</span>
                </div>
              )}
              {result?.pendingBuilds !== undefined && result.pendingBuilds.length > 0 && (
                <div className={styles.previewLine}>
                  <span className={styles.previewKey}>脚本审批</span>
                  <span className={styles.previewVal}>
                    以下包的构建脚本待 pnpm 审批（在 profile pnpm 设置中允许后重试）：
                    {result.pendingBuilds.join("、")}
                  </span>
                </div>
              )}
              {(resultText() !== "" || result?.warnings !== undefined) && (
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
          )}
        </div>
      </div>
    </Overlay>
  );
}
