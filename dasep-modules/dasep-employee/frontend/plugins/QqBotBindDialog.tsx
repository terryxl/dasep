/**
 * QQ 机器人扫码绑定弹窗（市场「插件」tab，S29）。
 *
 * ## 行为约定（极简版，2026-10-28 第二次收敛）
 *
 * - **弹窗里永远只有二维码**：打开即拉码，拿到后一直展示；扫码成功/失败都不切页面。
 * - 打开时后端若已处于 saving/bound/failed（拿不到码），**自动 refresh 一次**换新码，
 *   不再显示"已扫码，机器人连接中"之类的过渡文案（用户明确要求去掉）。
 * - 仅在完全没有码且还没拉到时，短暂显示"正在请求二维码…"。
 * - **常驻「解绑」按钮**：点击 → 调插件 unbind → 清掉本会话缓存的码 → refresh 出新码，
 *   弹窗保持打开并直接显示新二维码（不关闭、不切页）。
 * - 用户自己关闭（X / 点蒙层），组件不自动关。
 *
 * 注：插件 `@tencent-connect/dsh-qqbot` 在当前环境下凭据持久化会失败（cordis.patch.yml
 * 含 DSH 专属 `!!js` 标签，插件自带 js-yaml 解析抛错），扫码后后端停在 saving、bot 经
 * fallback 直连。这不影响本弹窗"出码 → 解绑 → 新码 → 用户关闭"的交互。
 *
 * ## 为什么是"壳"而不是自研绑定
 *
 * QQ 协议 / 扫码 / 凭据落盘全部由 DSH 官方插件 `@tencent-connect/dsh-qqbot` 完成；
 * dasep 不持有 AppSecret、不实现协议。插件在 DSH webserver 同源挂了一组普通 HTTP
 * 路由（见插件 dist/shared/bind-protocol.ts），本弹窗只是把这些路由包成市场风格的弹窗：
 *
 *   GET  /qqbot/im-qqbot/bind          查绑定状态（轮询）
 *   POST /qqbot/im-qqbot/bind/refresh  刷新二维码
 *   POST /qqbot/im-qqbot/bind/unbind   解绑
 *
 * 浏览器同源 fetch（dasep 页与 DSH webserver 同源），带不上 DSH 鉴权 cookie 也无妨——
 * 插件路由只做 Origin 同源校验（trusted()），不查 connection。
 *
 * AppSecret 全程不出插件进程（协议里就不回传）；扫码成功后由插件自己写配置 + HMR。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Overlay, ICONS, toast } from "@dasep-ai/component";
import { openExternalLink, hasShellBridge } from "../lib/openExternal";
import styles from "../market/market.module.scss";

/** 插件绑定状态线上形态（与 dsh-qqbot dist/shared/bind-protocol.d.ts 对齐）。 */
type BindState =
  | { phase: "starting"; expired?: boolean }
  | { phase: "waiting"; url: string; qrSvg?: string; issuedAt: number; expired?: boolean }
  | { phase: "saving" }
  | { phase: "failed"; reason: string }
  | { phase: "bound"; appId: string };

const BASE = "/qqbot/im-qqbot";

async function fetchState(): Promise<BindState> {
  const r = await fetch(`${BASE}/bind`, { cache: "no-store" });
  if (!r.ok) throw new Error(`插件响应异常（HTTP ${r.status}），请确认 @tencent-connect/dsh-qqbot 已启用`);
  return (await r.json()) as BindState;
}

async function postAction(path: string): Promise<void> {
  const r = await fetch(`${BASE}${path}`, { method: "POST" });
  if (!r.ok) {
    let msg = `HTTP ${r.status}`;
    try {
      const body = (await r.json()) as { error?: string };
      if (body?.error) msg = body.error;
    } catch {
      /* 非 JSON 响应用默认文案 */
    }
    throw new Error(msg);
  }
}

/**
 * @param onClose 关闭弹窗回调（用户自行关闭，组件不自动关）。
 */
export default function QqBotBindDialog({ onClose }: { onClose: () => void }) {
  // 缓存二维码：只在拿到 waiting 时写入，其余状态**不清除**，页面永远只展示码。
  const [qr, setQr] = useState<{ qrSvg?: string; url?: string } | null>(null);
  // 硬错误（插件未启用 / 路由不可达）：与扫码成败无关，必须可见。
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  // 打开后端不在 waiting（无码可拿）时，自动 refresh 换新码（8s 节流，防止轮询里循环刷）。
  const lastAutoRefresh = useRef(0);

  const stopPoll = useCallback(() => {
    if (timer.current !== null) {
      clearInterval(timer.current);
      timer.current = null;
    }
  }, []);

  const refreshQr = useCallback(async () => {
    await postAction("/bind/refresh");
    const s = await fetchState();
    if (s.phase === "waiting" && (s.qrSvg || s.url)) {
      setQr({ qrSvg: s.qrSvg, url: s.url });
    }
    return s;
  }, []);

  const pollTick = useCallback(async () => {
    try {
      const s = await fetchState();
      setError(null);
      // 仅从 waiting 取码并缓存（不清除）；其余状态忽略，页面不切换。
      if (s.phase === "waiting" && (s.qrSvg || s.url)) {
        setQr((prev) => {
          if (prev && prev.qrSvg === s.qrSvg && prev.url === s.url) return prev;
          return { qrSvg: s.qrSvg, url: s.url };
        });
        // 未过期 → 到此为止；已过期（插件 2026-10-30 起过期即停，不再自动续码）
        // → 落到下方自动换码分支。弹窗开着才轮询，天然满足「打开时才刷新」。
        if (s.expired !== true) return;
      }
      // 一直拿不到码（saving/bound/failed/starting 卡住）→ 节流自动换一张新码，不出文案页。
      if (Date.now() - lastAutoRefresh.current > 8000) {
        lastAutoRefresh.current = Date.now();
        try {
          await refreshQr();
        } catch {
          /* refresh 失败留给下一次轮询/手动刷新，不放大成硬错误 */
        }
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [refreshQr]);

  // 打开即拉一次，之后每 1.5s 轮询（仅用于保持二维码新鲜）。
  useEffect(() => {
    void pollTick();
    timer.current = setInterval(() => void pollTick(), 1500);
    return stopPoll;
  }, [pollTick, stopPoll]);

  const doRefreshQr = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await refreshQr();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  // 解绑：调插件 unbind → 清本会话缓存 → 立刻出新码，弹窗保持打开。
  const doUnbind = async () => {
    if (busy) return;
    if (!window.confirm("确定解绑 QQ 机器人？解绑后将显示新的绑定二维码。")) return;
    setBusy(true);
    setError(null);
    try {
      await postAction("/bind/unbind");
      toast("已解绑，请重新扫码绑定");
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // 未绑定（插件 409）不算失败：照样刷新出新码，让用户能直接扫。
      if (!msg.includes("未绑定")) {
        setError(msg);
        setBusy(false);
        return;
      }
      toast("当前未绑定，已刷新二维码");
    }
    setQr(null);
    lastAutoRefresh.current = 0;
    try {
      await refreshQr();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Overlay onBackdropClick={onClose}>
      <div className={`${styles.cdPanel} ${styles.cdPanelPlugin}`} role="dialog" aria-modal="true" aria-label="QQ 机器人绑定">
        <div className={styles.cdHead}>
          <span className={styles.cdDot} style={{ background: "linear-gradient(135deg,#12b7f5,#2b6cff)" }} />
          <span className={styles.cdTitle}>QQ 机器人绑定</span>
          <button className={styles.cdClose} type="button" aria-label="关闭" onClick={onClose}>
            {ICONS["x"]}
          </button>
        </div>

        <div className={styles.cdBody}>
          {error !== null && <p className={styles.cdError}>{error}</p>}

          {qr !== null ? (
            <>
              <div style={{ display: "flex", justifyContent: "center", padding: "10px 0 4px" }}>
                {qr.qrSvg ? (
                  <img
                    src={qr.qrSvg}
                    alt="QQ 机器人绑定二维码"
                    style={{ width: 224, height: 224, border: "1px solid var(--line)", borderRadius: 10 }}
                  />
                ) : (
                  <div style={{ width: 224, height: 224 }} />
                )}
              </div>
              <div className={styles.modalHint} style={{ textAlign: "center" }}>
                用<strong>手机 QQ</strong> 扫码完成机器人绑定（扫码成功与否本页不变，关闭即可）
              </div>
              {qr.url && (
                <div style={{ textAlign: "center", marginTop: 6 }}>
                  <a
                    href={qr.url}
                    target="_blank"
                    rel="noreferrer"
                    data-dasep-external="self"
                    style={{ fontSize: 12, color: "var(--brand)" }}
                    onClick={(e) => {
                      // 浏览器：不拦，原生 target=_blank 最稳（window.open 会被弹窗拦截）。
                      if (!hasShellBridge()) return;
                      // 壳（WebView2）不吃 target=_blank：显式交给系统浏览器，失败给可见反馈。
                      e.preventDefault();
                      e.stopPropagation();
                      void openExternalLink(qr.url as string).then((r) => {
                        if (r === "opened") return;
                        toast(r === "copied" ? "已复制扫码链接，粘贴到浏览器打开" : "打开失败：请手动复制链接", {
                          kind: "info",
                        });
                      });
                    }}
                  >
                    二维码显示异常？点此用浏览器打开扫码
                  </a>
                </div>
              )}
            </>
          ) : (
            <div style={{ padding: "24px 4px", textAlign: "center", color: "var(--text-3)", fontSize: 13 }}>
              正在请求二维码…
            </div>
          )}

          <div style={{ display: "flex", gap: 10, justifyContent: "center", marginTop: 14, flexWrap: "wrap" }}>
            <button type="button" className={styles.gbtn} disabled={busy} onClick={() => void doRefreshQr()}>
              {busy ? "处理中…" : "刷新二维码"}
            </button>
            <button type="button" className={styles.gbtn} disabled={busy} onClick={() => void doUnbind()}>
              {busy ? "处理中…" : "解绑"}
            </button>
          </div>
        </div>
      </div>
    </Overlay>
  );
}
