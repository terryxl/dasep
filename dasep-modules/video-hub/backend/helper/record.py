"""页面音频录制：在浏览器页面内用 MediaRecorder 录制视频元素的声音。

服务于「播放录音 → ASR 转文字」链路：从真实浏览器播放的视频里录下声音，落盘为
WebM/Opus，后续交给 ASR（如 whisper 本地模型）转写。

原理：把页面里的 <video> 元素接到 WebAudio 的 MediaStreamDestination，再用
MediaRecorder 录制该流。这样：
- 录制的是视频自身正在播放的音频，不是麦克风、也不依赖系统声卡回环（loopback）；
- 走页面渲染管线，窗口被遮挡不影响；
- 录制时页面可保持静音（只接录制目标，不接扬声器），避免外放噪音。

用法示例::

    from helper.record import record_page_audio

    info = record_page_audio(page, "audio.webm", duration=10)   # 录 10 秒
    print(info["path"], info["size_bytes"])
"""
from __future__ import annotations

import base64
import pathlib
from typing import Any

from playwright.sync_api import Page

# 在页面内初始化录音：选择主播放的 <video>，接 WebAudio 录制流，启动 MediaRecorder。
_SETUP_JS = r"""
(() => {
  const sel = '__SEL__';
  const videos = document.querySelectorAll(sel);
  const v = Array.from(videos).find(x => !x.paused) || videos[0] || null;
  if (!v) return {ok:false, reason:'no <video> element matching "' + sel + '"'};
  // 回退到视频开头再录：避免页面加载/等待期间视频已播了一段，导致漏掉开头
  try { if (isFinite(v.currentTime) && v.currentTime > 0.5) v.currentTime = 0; } catch (e) {}
  try { if (v.paused) v.play(); } catch (e) {}
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return {ok:false, reason:'no AudioContext'};
  try {
    if (window.__rec) { try { window.__rec.ctx.close(); } catch (e) {} }
    const ctx = new Ctx();
    const src = ctx.createMediaElementSource(v);
    const dest = ctx.createMediaStreamDestination();
    src.connect(dest);                      // 只接录制目标，页面可保持静音但声音照常被录
    if (ctx.state === 'suspended') ctx.resume();
    const mime = 'audio/webm;codecs=opus';
    const rec = new MediaRecorder(
      dest.stream,
      MediaRecorder.isTypeSupported(mime) ? {mimeType: mime} : undefined
    );
    const chunks = [];
    rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    rec.start(500);
    window.__rec = {rec: rec, chunks: chunks, ctx: ctx};
    return {ok:true, state:ctx.state, duration:(v.duration && isFinite(v.duration) ? v.duration : null)};
  } catch (e) {
    return {ok:false, reason:String((e && e.message) || e)};
  }
})()
"""

# 停止录音并取回 base64 数据。
_STOP_JS = r"""
(() => {
  const r = window.__rec;
  if (!r) return {ok:false, reason:'no recorder'};
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return; done = true;
      const blob = new Blob(r.chunks, {type: (r.rec.mimeType || 'audio/webm')});
      const fr = new FileReader();
      fr.onloadend = () => resolve({ok:true, data:fr.result, size:blob.size, type:blob.type});
      fr.onerror = () => resolve({ok:false, reason:'FileReader error'});
      fr.readAsDataURL(blob);
    };
    r.rec.onstop = finish;
    try { r.rec.stop(); } catch (e) { finish(); }
    setTimeout(finish, 15000);   // 兜底：15 秒内未触发 onstop 也回数据，避免挂死
  });
})()
"""


def record_page_audio(
    page: Page,
    out_path: str | pathlib.Path,
    duration: float | None = None,
    video_selector: str = "video",
) -> dict[str, Any]:
    """在页面里录制当前播放视频的声音，落盘为 WebM/Opus。

    Args:
        page: 已打开目标页面、视频正在播放的 Playwright 页面。
        out_path: 输出音频文件路径（建议 .webm）。
        duration: 录音秒数；None 时用视频自身时长（上限 120 秒）。
        video_selector: 定位视频元素的 CSS 选择器（默认取页面里正在播放的 <video>）。

    Returns:
        dict: {"path", "duration_s", "size_bytes", "mime"}。

    Raises:
        RuntimeError: 页面里没有视频 / 初始化失败 / 无法确定时长。
    """
    setup = _SETUP_JS.replace("__SEL__", video_selector)
    init = page.evaluate(setup)
    if not isinstance(init, dict) or not init.get("ok"):
        raise RuntimeError(f"页面内录音初始化失败: {init}")

    if duration is None:
        duration = float(init.get("duration") or 0)
        if duration <= 0:
            raise RuntimeError("无法获取视频时长，请用 duration 参数显式指定录音秒数")
        duration = min(duration + 1.0, 120.0)

    page.wait_for_timeout(int(duration * 1000))
    result = page.evaluate(_STOP_JS)  # sync API 的 evaluate 不带 timeout 参数（JS 端已加兜底）
    if not isinstance(result, dict) or not result.get("ok"):
        raise RuntimeError(f"停止录音 / 取回数据失败: {result}")

    data_url = result["data"]  # "data:audio/webm;codecs=opus;base64,...."
    _, _, b64 = data_url.partition(",")
    raw = base64.b64decode(b64)

    out = pathlib.Path(out_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(raw)

    return {
        "path": str(out),
        "duration_s": round(float(duration), 2),
        "size_bytes": len(raw),
        "mime": result.get("type", "audio/webm"),
    }
