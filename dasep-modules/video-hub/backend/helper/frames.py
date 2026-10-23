"""按转写片段起始时间抓取视频帧：从视频元素截取每个 segment 起点那一帧。

服务于「转写 → 图文素材」链路：转写结果把视频切成分段（每段带 start/end），
这里在真实浏览器里把视频定位到每个 ``start`` 秒、暂停，再对视频元素截图，
保存 ``seg_<序号>_<start>s.png``，方便后续按片段配图 / 人工核对。

- 复用 CDP 附加（窗口被遮挡不受影响）；
- 每个片段先 seek 到 start、暂停，等画面稳定后再取元素截图，保证帧是那一秒的画面。

用法示例::

    from helper.frames import capture_segment_frames

    info = capture_segment_frames(
        url="https://www.douyin.com/video/7677307541999784335",
        segments=[{"start": 0.0, "end": 6.4}, {"start": 6.4, "end": 13.2}],
        out_dir="temp/douyin/frames",
    )
    print(info)   # [{"index","start","path","bbox"}, ...]
"""
from __future__ import annotations

import pathlib
from typing import Any, Sequence

from playwright.sync_api import Page

from .browser import ensure_browser, BrowserHandle
from .capture import connect, pick_page

# 暂停并把视频 seek 到目标时间，返回视频边界框，用于元素截图。
_SEEK_JS = r"""
(() => {
  const sel = '__SEL__';
  const videos = document.querySelectorAll(sel);
  const v = Array.from(videos).find(x => !x.paused) || videos[0] || null;
  if (!v) return {ok:false, reason:'no <video> element matching "' + sel + '"'};
  const t = Number('__T__');
  try { v.pause(); } catch (e) {}
  try { v.currentTime = t; } catch (e) { return {ok:false, reason:String(e)}; }
  const r = v.getBoundingClientRect();
  return {
    ok:true, target:t, current:v.currentTime, duration:(v.duration && isFinite(v.duration) ? v.duration : null),
    ready:v.readyState, bbox:{x:r.x, y:r.y, w:r.width, h:r.height}
  };
})()
"""


def _seek_frame(
    page: Page,
    video_selector: str,
    target: float,
    settle_ms: int = 1000,
    retries: int = 6,
) -> dict[str, Any] | None:
    """把视频 seek 到 target 秒并暂停，返回该元素信息。

    首次直接 seek 到 target；若未就位（抖音播放器会对齐关键帧产生偏移），
    用「当前值 + 剩余偏移」迭代修正，尽量逼近目标时间。
    """
    cur_target = float(target)
    last = None
    for _ in range(retries):
        js = _SEEK_JS.replace("__SEL__", video_selector).replace("__T__", str(cur_target))
        info = page.evaluate(js)
        if not isinstance(info, dict) or not info.get("ok"):
            return info
        page.wait_for_timeout(settle_ms)
        cur = float(info.get("current") or 0)
        if abs(cur - target) < 1.2:
            return info
        last = info
        cur_target = cur + (target - cur)  # 用差值再定位一次
    return last


def capture_segment_frames(
    url: str,
    segments: Sequence[dict[str, Any]],
    out_dir: str | pathlib.Path,
    cdp_port: int = 9222,
    browser: str = "chrome",
    handle: BrowserHandle | None = None,
    video_selector: str = "video",
    wait_ready: int = 12000,
    settle_ms: int = 1000,
    close_browser: bool = True,
) -> list[dict[str, Any]]:
    """对每个转写片段起始时间抓一帧视频画面。

    Args:
        url: 视频页地址。
        segments: [{"start":..,"end":..,"text":..}, ...]；取每个 start 秒截帧。
        out_dir: 帧图片输出目录（如 temp/douyin/frames）。
        cdp_port / browser / handle: 与 capture 一致，浏览器附加方式。
        video_selector: 定位视频元素的 CSS 选择器。
        wait_ready: 打开页面后等待毫秒数（等视频可 seek）。
        settle_ms: seek 后等待画面稳定再截图的毫秒数。
        close_browser: 结束时是否关闭自启动的浏览器。

    Returns:
        list: [{"index","start","path","bbox"}, ...]。
    """
    out = pathlib.Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)

    own_handle = handle is None
    if own_handle:
        handle = ensure_browser(port=cdp_port, prefer=browser)

    frames: list[dict[str, Any]] = []
    try:
        with connect(handle) as b:
            try:
                page = b.new_page()
            except Exception:
                page = pick_page(b)
            page.goto(url, wait_until="domcontentloaded", timeout=20_000)
            page.wait_for_timeout(wait_ready)

            for i, seg in enumerate(segments):
                start = float(seg.get("start") or 0.0)
                info = _seek_frame(page, video_selector, start, settle_ms=settle_ms)
                if not isinstance(info, dict) or not info.get("ok"):
                    frames.append({"index": i, "start": round(start, 2),
                                   "path": None, "reason": info.get("reason") if isinstance(info, dict) else None})
                    continue
                bbox = info.get("bbox") or {}
                # 以视频元素边界框裁剪整页截图，避免把页面其它 UI 一起截进去
                shot = out / f"seg_{i:02d}_{start:.2f}s.png"
                try:
                    page.screenshot(
                        path=str(shot),
                        clip={"x": bbox["x"], "y": bbox["y"],
                              "width": bbox["w"], "height": bbox["h"]},
                    )
                    frames.append({"index": i, "start": round(start, 2),
                                   "path": str(shot),
                                   "bbox": {k: round(float(v), 1) for k, v in bbox.items()}})
                except Exception as exc:
                    frames.append({"index": i, "start": round(start, 2),
                                   "path": None, "reason": f"{type(exc).__name__}: {exc}"})
    finally:
        if own_handle and close_browser:
            handle.close()
    return frames


def attach_frame_paths(
    segments: Sequence[dict[str, Any]],
    frames: Sequence[dict[str, Any]],
) -> list[dict[str, Any]]:
    """把抓帧结果并入转写片段：给每个片段加 ``frame`` 字段（该片段起始帧截图路径）。

    供 start.py 在 ASR + 抓帧后合并使用；frames 按 index 对齐到 segments。
    返回新列表，不改动原 segments。
    """
    index_map: dict[int, dict[str, Any]] = {
        f.get("index"): f for f in frames if f.get("index") is not None
    }
    out: list[dict[str, Any]] = []
    for i, seg in enumerate(segments):
        s = dict(seg)
        s.pop("frame", None)
        fr = index_map.get(i) or (frames[i] if i < len(frames) else None)
        if fr and fr.get("path"):
            s["frame"] = fr["path"]
        out.append(s)
    return out
