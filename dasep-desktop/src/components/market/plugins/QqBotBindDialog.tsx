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
 * 状态机（BindStateWire）：starting → waiting(带 qrSvg) → saving → bound(appId) / failed。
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
  // 打开时的初始 phase：bound = 已绑定过（误点扫码连接），显示已绑定页再自动关。
  const initialPhase = useRef<string | null>(null);
  // 这次弹窗里是否真的看到过 waiting（二维码已展示）。只有看过 waiting 之后再变 saving，
  // 才算"用户刚扫完码"——立刻关弹窗。打开时直接就是 saving（上次扫码还在写凭据），
  // 不能关，要正常显示"绑定中"页。
  const sawWaiting = useRef(false);

  const stopPoll = useCallback(() => {
    if (timer.current !== null) {
      clearInterval(timer.current);
      timer.current = null;
    }
  }, []);

  const refresh = useCallback(async () => {
    setError(null);
    try {
      let s = await fetchState();
      // 插件 wireState() 没有 bound 状态：扫码成功后 phase 永远停在 saving（粘性）。
      // 打开弹窗时如果直接是 saving（本次没看过二维码），就是"已绑定过"，转成 bound 显示。
      if (initialPhase.current === null && s.phase === "saving") {
        s = { phase: "bound", appId: (s as { appId?: string }).appId ?? "" };
      }
      if (initialPhase.current === null) initialPhase.current = s.phase;
      if (s.phase === "waiting" || s.phase === "starting") sawWaiting.current = true;
      setState(s);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  // 打开即拉一次；waiting / starting 期间每 1.5s 轮询推进状态机。
  useEffect(() => {
    void refresh();
    timer.current = setInterval(() => {
      void (async () => {
        try {
          const s = await fetchState();
          if (s.phase === "waiting" || s.phase === "starting") sawWaiting.current = true;
          // 本次弹窗里看过二维码后再变 saving = 用户刚扫完码 → 切成功页（bound），
          // 由下面的 effect toast + 1.5s 自动关。
          if (s.phase === "saving" && sawWaiting.current) {
            setState({ phase: "bound", appId: (s as { appId?: string }).appId ?? "" });
            stopPoll();
            return;
          }
          // 轮询中遇到 saving（本次没看过 waiting = 插件重启后粘性 saving）→ 当 bound 处理。
          if (s.phase === "saving" && !sawWaiting.current) {
            setState({ phase: "bound", appId: (s as { appId?: string }).appId ?? "" });
            stopPoll();
            return;
          }
          setState(s);
          if (s.phase === "bound" || s.phase === "failed") stopPoll();
        } catch {
          /* 轮询偶发失败不打扰用户，下一拍再试 */
        }
      })();
    }, 1500);
    return stopPoll;
  }, [refresh, stopPoll, onClose]);

  // 进入 bound 就 toast + 1.5s 自动关（无论扫码流程中刚成功，还是打开时已绑定）。
  // 底部按钮（解绑/完成）保持不变，用户手快可在自动关前点解绑。
  useEffect(() => {
    if (state?.phase !== "bound") return;
    toast(state.appId ? `QQ 机器人已绑定（AppID ${state.appId}）` : "QQ 机器人绑定成功");
    const t = setTimeout(onClose, 1500);
    return () => clearTimeout(t);
  }, [state?.phase, state?.appId, onClose]);

  const doRefreshQr = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await postAction("/bind/refresh");
      await refresh();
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

          {phase === "bound" ? (
            <div style={{ padding: "18px 4px" }}>
              <div style={{ fontSize: 30, textAlign: "center" }}>✅</div>
              <div style={{ fontSize: 14, fontWeight: 600, textAlign: "center", marginTop: 8 }}>已绑定</div>
              {state?.appId ? (
                <div style={{ fontSize: 12.5, color: "var(--text-3)", textAlign: "center", marginTop: 6 }}>
                  AppID {state.appId} · QQ 私聊与群聊已接入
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
              <div style={{ fontSize: 13.5, marginTop: 10 }}>已扫码，插件正在写入凭据并连接…</div>
              <div style={{ fontSize: 12, color: "var(--text-3)", marginTop: 8 }}>
                首次绑定若停留在此页较久，可重启应用后重新打开本弹窗查看二维码。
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
