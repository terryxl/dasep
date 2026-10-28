/**
 * QQ 机器人扫码绑定弹窗（市场「插件」tab，S29）。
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
 * ## 状态机（BindStateWire，插件 v0.5.3）
 *
 *   starting → waiting(带 qrSvg) → saving → (插件写凭据 + HMR 重载) → bound(appId)
 *
 * 协议本身带 bound：**已绑定 fiber** 的路由（boundAppId）优先返回
 * `{phase:'bound', appId}`；**未绑定 fiber** 的 wireState() 只有
 * starting/waiting/saving/failed——扫码成功后停在 saving（粘性），直到
 * persistCredentials 写完 cordis.patch.yml 触发 HMR 重载，新 fiber 以凭据启动、
 * 路由切换为 boundAppId 形态后才返回真 bound。因此前端不做任何 saving→bound 的
 * 猜测转换，两个用户可见流程：
 *
 *   1. 未绑定：waiting 出二维码 → 扫码后 saving 显示「绑定中」页（写凭据/重载中）→
 *      轮询等到真 bound → 已绑定页 + toast + 1.5s 自动关。
 *   2. 已绑定：打开即返回 bound → 已绑定页**常驻展示**（不自动关、不 toast），
 *      解绑 / 完成按钮始终可用。
 *
 * 浏览器同源 fetch（dasep 页与 DSH webserver 同源），带不上 DSH 鉴权 cookie 也无妨——
 * 插件路由只做 Origin 同源校验（trusted()），不查 connection。
 *
 * AppSecret 全程不出插件进程（协议里就不回传）；扫码成功后由插件自己写配置 + HMR。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Overlay, ICONS, toast } from "@dasep-ai/component";
import styles from "../../../styles/market.module.scss";

/** 插件绑定状态线上形态（与 dsh-qqbot dist/shared/bind-protocol.d.ts 对齐）。 */
type BindState =
  | { phase: "starting" }
  | { phase: "waiting"; url: string; qrSvg?: string; issuedAt: number }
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
 * @param onClose 关闭弹窗；bound 变化（刚绑定成功 / 解绑）时回调刷新插件列表。
 */
export default function QqBotBindDialog({ onClose }: { onClose: () => void }) {
  const [state, setState] = useState<BindState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  // 打开弹窗时收到的第一个 phase：
  //  - 'bound' = 早已绑定过（查看状态/误点）→ 已绑定页常驻，不自动关、不 toast；
  //  - 其他    = 本次是真实绑定流程 → 走到 bound 时视为「刚绑定成功」，toast + 自动关。
  //    （含打开即 saving 的残留窗口：上次扫码还在写凭据，等重载后的真 bound 收敛。）
  const initialPhase = useRef<string | null>(null);

  const stopPoll = useCallback(() => {
    if (timer.current !== null) {
      clearInterval(timer.current);
      timer.current = null;
    }
  }, []);

  /**
   * 拉一次状态并推进 UI。协议自带 bound（已绑定 fiber 的 boundAppId 路由优先），
   * 前端不猜测：saving 就显示「绑定中」页继续轮询，等真 bound 再切已绑定页。
   */
  const pollTick = useCallback(async () => {
    try {
      const s = await fetchState();
      if (initialPhase.current === null) initialPhase.current = s.phase;
      setError(null);
      setState(s);
      // bound / failed 是终态：停轮询（failed 由「重新生成二维码」按钮重试）。
      if (s.phase === "bound" || s.phase === "failed") stopPoll();
    } catch (e) {
      // 首拉失败必须可见（插件未启用 / 路由不存在）；轮询中的偶发失败不打扰，下一拍再试。
      if (initialPhase.current === null) setError(e instanceof Error ? e.message : String(e));
    }
  }, [stopPoll]);

  // 打开即拉一次；starting / waiting / saving 期间每 1.5s 轮询推进状态机。
  useEffect(() => {
    void pollTick();
    timer.current = setInterval(() => void pollTick(), 1500);
    return stopPoll;
  }, [pollTick, stopPoll]);

  // bound 的窄化视图（null = 不在 bound 态）：状态机渲染与自动关 effect 共用。
  const bound = state !== null && state.phase === "bound" ? state : null;

  // 「刚绑定成功」（本次会话内走到 bound）→ toast + 1.5s 自动关；
  // 打开时就已绑定（initialPhase === 'bound'）→ 已绑定页常驻展示，不自动关。
  useEffect(() => {
    if (bound === null || initialPhase.current === "bound") return;
    toast(bound.appId ? `QQ 机器人已绑定（AppID ${bound.appId}）` : "QQ 机器人绑定成功");
    const t = setTimeout(onClose, 1500);
    return () => clearTimeout(t);
  }, [bound, onClose]);

  const doRefreshQr = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await postAction("/bind/refresh");
      await pollTick();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const doUnbind = async () => {
    if (busy) return;
    if (!window.confirm("确定解绑 QQ 机器人？插件将重载并回到待扫码状态。")) return;
    setBusy(true);
    setError(null);
    try {
      await postAction("/bind/unbind");
      toast("已解绑，插件将重新进入扫码流程");
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  const phase = state?.phase;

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

          {bound !== null ? (
            <div style={{ padding: "18px 4px" }}>
              <div style={{ fontSize: 30, textAlign: "center" }}>✅</div>
              <div style={{ fontSize: 14, fontWeight: 600, textAlign: "center", marginTop: 8 }}>已绑定</div>
              {bound.appId ? (
                <div style={{ fontSize: 12.5, color: "var(--text-3)", textAlign: "center", marginTop: 6 }}>
                  AppID {bound.appId} · QQ 私聊与群聊已接入
                </div>
              ) : (
                <div style={{ fontSize: 12.5, color: "var(--text-3)", textAlign: "center", marginTop: 6 }}>
                  QQ 私聊与群聊已接入
                </div>
              )}
              <div style={{ display: "flex", gap: 10, justifyContent: "center", marginTop: 20 }}>
                <button type="button" className={styles.gbtn} disabled={busy} onClick={() => void doUnbind()}>
                  {busy ? "处理中…" : "解绑"}
                </button>
                <button type="button" className={styles.gbtn} onClick={onClose}>完成</button>
              </div>
            </div>
          ) : phase === "waiting" ? (
            <>
              <div style={{ display: "flex", justifyContent: "center", padding: "10px 0 4px" }}>
                {state?.qrSvg ? (
                  <img
                    src={state.qrSvg}
                    alt="QQ 机器人绑定二维码"
                    style={{ width: 224, height: 224, border: "1px solid var(--line)", borderRadius: 10 }}
                  />
                ) : (
                  <div style={{ width: 224, height: 224 }} />
                )}
              </div>
              <div className={styles.modalHint} style={{ textAlign: "center" }}>
                用<strong>手机 QQ</strong> 扫码，完成机器人绑定（轮询自动进行中）
              </div>
              {state?.url && (
                <div style={{ textAlign: "center", marginTop: 6 }}>
                  <a
                    href={state.url}
                    target="_blank"
                    rel="noreferrer"
                    style={{ fontSize: 12, color: "var(--brand)" }}
                  >
                    二维码显示异常？点此用浏览器打开扫码
                  </a>
                </div>
              )}
              <div style={{ display: "flex", justifyContent: "center", marginTop: 14 }}>
                <button type="button" className={styles.gbtn} disabled={busy} onClick={() => void doRefreshQr()}>
                  {busy ? "刷新中…" : "刷新二维码"}
                </button>
              </div>
            </>
          ) : phase === "saving" ? (
            <div style={{ padding: "28px 4px", textAlign: "center" }}>
              <div style={{ fontSize: 28 }}>⏳</div>
              <div style={{ fontSize: 13.5, marginTop: 10 }}>已扫码，绑定中…</div>
              <div style={{ fontSize: 12, color: "var(--text-3)", marginTop: 8 }}>
                正在写入凭据并重载插件，通常几秒内完成；完成后会自动显示已绑定页。
              </div>
            </div>
          ) : phase === "failed" ? (
            <div style={{ padding: "20px 4px", textAlign: "center" }}>
              <div style={{ fontSize: 28 }}>⚠️</div>
              <div style={{ fontSize: 13.5, marginTop: 10 }}>绑定失败</div>
              <div style={{ fontSize: 12.5, color: "var(--text-3)", marginTop: 6 }}>{state?.reason}</div>
              <div style={{ display: "flex", justifyContent: "center", marginTop: 16 }}>
                <button type="button" className={`${styles.gbtn} ${styles.gbtnPrimary}`} disabled={busy} onClick={() => void doRefreshQr()}>
                  {busy ? "处理中…" : "重新生成二维码"}
                </button>
              </div>
            </div>
          ) : (
            <div style={{ padding: "28px 4px", textAlign: "center", color: "var(--text-3)", fontSize: 13 }}>
              正在向插件请求绑定二维码…
            </div>
          )}
        </div>
      </div>
    </Overlay>
  );
}
