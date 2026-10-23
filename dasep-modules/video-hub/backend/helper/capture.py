"""通过 Playwright ``connect_over_cdp`` 附加到真实浏览器，从渲染层截图。

截图取自浏览器渲染管线：窗口被其他窗口覆盖 / 遮挡时，画面内容依然正确，
不受屏幕抓图（ImageGrab / mss / pyautogui）那种「被覆盖就失效」的影响。

用法示例::

    from helper.browser import ensure_browser
    from helper.capture import screenshot_url

    handle = ensure_browser()
    page, shot = screenshot_url(handle, url="https://example.com", out_path="shot.png")
    # 返回的 page 可继续控制：播放视频、滚动、等待等
"""
from __future__ import annotations

import base64
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

from playwright.sync_api import Browser, Page, sync_playwright

from .browser import BrowserHandle


@contextmanager
def connect(handle: BrowserHandle) -> Iterator[Browser]:
    """建立到真实浏览器的 CDP 连接（连接关闭不影响浏览器进程本身）。"""
    with sync_playwright() as pw:
        try:
            browser = pw.chromium.connect_over_cdp(handle.endpoint, timeout=15_000)
        except Exception as exc:
            raise RuntimeError(
                f"无法连接到 CDP 端点 {handle.endpoint}，请确认浏览器已带 "
                "--remote-debugging-port 启动（见 helper.browser.ensure_browser）。"
            ) from exc
        try:
            yield browser
        finally:
            try:
                browser.close()  # 只断开连接，不关闭浏览器
            except Exception:
                pass


def pick_page(browser: Browser, url_contains: str | None = None) -> Page:
    """从已附加的浏览器里挑一个可用标签页。

    优先 ``url_contains`` 命中的页面；否则返回最后一个非内部页（跳过 chrome://newtab 等）。
    """
    pages: list[Page] = []
    for context in browser.contexts:
        pages.extend(context.pages)
    if not pages:
        raise RuntimeError(
            "浏览器里没有任何已打开的标签页；请先在浏览器中打开目标页面，或传入 url 让本模块导航。"
        )
    if url_contains:
        for page in pages:
            try:
                if url_contains in (page.url or ""):
                    return page
            except Exception:
                continue
    for page in reversed(pages):
        url = (page.url or "").lower()
        if not url.startswith("chrome://") and not url.startswith("devtools://"):
            return page
    return pages[-1]


def screenshot_page(
    page: Page,
    out_path: str | Path,
    full_page: bool = False,
    wait_ms: int = 0,
    **screenshot_kwargs: Any,
) -> Path:
    """对指定页面截图（视口截图，不带浏览器标题栏）。"""
    out = Path(out_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    if wait_ms:
        page.wait_for_timeout(wait_ms)
    page.screenshot(path=str(out), full_page=full_page, **screenshot_kwargs)
    return out


def screenshot_url(
    handle: BrowserHandle,
    url: str | None = None,
    out_path: str | Path = "shot.png",
    full_page: bool = False,
    wait_ms: int = 1500,
    timeout_ms: int = 20_000,
    js: str | None = None,
    url_contains: str | None = None,
) -> tuple[Page, Path]:
    """附加到浏览器，按需导航并截图，返回 ``(page, 截图路径)``。

    - ``url=None``：截取当前已打开的页面（适合用户已手动打开并登录好的场景）；
    - ``url`` 非空：先导航（继承真实浏览器 cookie），可选执行 ``js``（如让视频播放）再截图；
    - ``js`` 示例: ``"document.querySelector('video')?.play()"``。
    """
    with connect(handle) as browser:
        if url:
            try:
                page = browser.new_page()
            except Exception:
                page = pick_page(browser)
            page.goto(url, wait_until="domcontentloaded", timeout=timeout_ms)
        else:
            page = pick_page(browser, url_contains=url_contains)
        if js:
            page.evaluate(js)
        if wait_ms:
            page.wait_for_timeout(wait_ms)
        out = Path(out_path)
        out.parent.mkdir(parents=True, exist_ok=True)
        page.screenshot(path=str(out), full_page=full_page)
        return page, out


# 在页面内读视频封面（<video>.poster 或封面 img），并用页面 fetch 下载回 base64。
# 页面内 fetch 会带上 douyin 域名的 cookie 与签名，能绕过 CDN 的 403 限制。
_FETCH_COVER_JS = r"""
(async () => {
  const v = document.querySelector('video') || null;
  let src = (v && v.poster) ? v.poster : '';
  if (!src) {
    const img = document.querySelector('img[src*="douyinpic"]')
      || document.querySelector('img[src*="douyincdn"]') || null;
    src = img ? img.src : '';
  }
  if (!src) return {ok:false, reason:'no video.poster / cover img src'};
  try {
    const resp = await fetch(src, {credentials:'include'});
    if (!resp.ok) return {ok:false, reason:'fetch ' + resp.status};
    const blob = await resp.blob();
    const dataUrl = await new Promise((resolve) => {
      const fr = new FileReader();
      fr.onloadend = () => resolve(fr.result);
      fr.readAsDataURL(blob);
    });
    return {ok:true, src:src, mime:blob.type, size:blob.size, data:dataUrl};
  } catch (e) {
    return {ok:false, reason:String((e && e.message) || e)};
  }
})()
"""


def _run_cover_fetch(page: Page) -> dict[str, Any]:
    """在页面上执行封面抓取 JS，返回结果 dict（含 src/mime/size/data）。"""
    res = page.evaluate(_FETCH_COVER_JS)
    if not isinstance(res, dict):
        return {"ok": False, "reason": "evaluate 未返回 dict"}
    return res


def download_cover_page(page: Page, out_path: str | Path) -> Path | None:
    """用已有页面下载视频封面到本地，返回路径；取不到封面返回 None。"""
    res = _run_cover_fetch(page)
    if not res.get("ok"):
        return None
    data_url = res["data"]
    _, _, b64 = data_url.partition(",")
    raw = base64.b64decode(b64)
    out = Path(out_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(raw)
    return out


def fetch_cover(
    handle: BrowserHandle,
    url: str,
    out_path: str | Path,
    wait_ms: int = 12000,
    timeout_ms: int = 20_000,
) -> tuple[Page, Path | None]:
    """打开视频页，下载视频封面图到本地，返回 ``(page, 封面路径或 None)``。

    封面地址带签名且受防盗链保护，直接 requests/Invoke-WebRequest 拿会 403；
    这里在页面内用 ``fetch``（带 cookie + 签名）取回并落盘为 PNG。
    """
    with connect(handle) as browser:
        try:
            page = browser.new_page()
        except Exception:
            page = pick_page(browser)
        page.goto(url, wait_until="domcontentloaded", timeout=timeout_ms)
        page.wait_for_timeout(wait_ms)
        out = download_cover_page(page, out_path)
        return page, out


def widen_viewport(page: Page, width: int = 1920, height: int = 1080) -> bool:
    """把页面视口 emulation 放大到 width×height。

    对 CDP 附加的已有浏览器，``page.set_viewport_size`` 不可用（属于其他 context），
    改用 CDP ``Emulation.setDeviceMetricsOverride`` 直接覆盖视口尺寸——
    页面按更大的 CSS 宽度重排，右侧作者/获赞等靠近边缘的数字就不会被切掉。
    """
    try:
        session = page.context.new_cdp_session(page)
        session.send(
            "Emulation.setDeviceMetricsOverride",
            {"width": width, "height": height, "deviceScaleFactor": 1, "mobile": False},
        )
        return True
    except Exception:
        try:
            page.set_viewport_size({"width": width, "height": height})
            return True
        except Exception:
            return False


def download_cover_url(page: Page, url: str, out_path: str | Path) -> Path | None:
    """用浏览器上下文（page.request，带 cookie）下载签名封面 URL 到本地。"""
    try:
        resp = page.request.get(url)
        if not resp.ok:
            return None
        raw = resp.body()
    except Exception:
        return None
    if not raw:
        return None
    out = Path(out_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(raw)
    return out


# ---------------------------------------------------------------------------
# 播放中捕获音视频（方案 B：不发额外网络请求）
# ---------------------------------------------------------------------------
# 浏览器播放视频时，CDP 的 Network.getResponseBody 拿不到流式媒体的已传字节
# （Chrome 不缓存媒体响应体，实测报 No data found for resource）。
# 因此用页面内 video.captureStream() + MediaRecorder 直接捕获「正在播放的
# 音视频流」落成 WebM —— 完全走渲染层，不额外发下载请求，流量与正常播放一致。
# 产物是浏览器原生 WebM；需要 mp4 时再用转封装工具转换。

_CAPTURE_SETUP_JS = r"""
(() => {
  const sel = '__SEL__';
  const videos = document.querySelectorAll(sel);
  const v = Array.from(videos).find(x => !x.paused) || videos[0] || null;
  if (!v) return {ok:false, reason:'no <video> element matching "' + sel + '"'};
  // 回退到开头再录：避免等待期已播一段、漏掉开头
  try { if (isFinite(v.currentTime) && v.currentTime > 0.5) v.currentTime = 0; } catch (e) {}
  try { if (v.paused) v.play(); } catch (e) {}
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return {ok:false, reason:'no AudioContext'};
  try {
    if (window.__vcap) { try { window.__vcap.rec && window.__vcap.rec.stop(); } catch (e) {} }
    const vs = v.captureStream();
    const videoTracks = vs.getVideoTracks();
    if (!videoTracks.length) return {ok:false, reason:'captureStream: no video track'};
    let stream = vs;   // captureStream 在 video 有声（未 muted）时自带音频轨
    if (!vs.getAudioTracks().length) {
      const ctx = new Ctx();
      const src = ctx.createMediaElementSource(v);
      const dest = ctx.createMediaStreamDestination();
      src.connect(dest);
      if (ctx.state === 'suspended') ctx.resume();
      stream = new MediaStream(videoTracks.concat(dest.stream.getAudioTracks()));
    }
    const mimes = ['video/webm;codecs=vp9,opus','video/webm;codecs=vp8,opus',
                   'video/webm;codecs=vp8,vorbis','video/webm'];
    const mime = mimes.find(m => MediaRecorder.isTypeSupported(m)) || '';
    const rec = new MediaRecorder(stream, mime ? {mimeType: mime} : undefined);
    const chunks = [];
    rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    rec.start(500);
    window.__vcap = {rec: rec, chunks: chunks, stream: stream};
    return {ok:true, mime: rec.mimeType,
            duration:(v.duration && isFinite(v.duration) ? v.duration : null)};
  } catch (e) {
    return {ok:false, reason:String((e && e.message) || e)};
  }
})()
"""

_CAPTURE_STOP_JS = r"""
(() => {
  const r = window.__vcap;
  if (!r || !r.rec) return {ok:false, reason:'no capture recorder'};
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return; done = true;
      window.__vcap.blob = new Blob(r.chunks, {type: (r.rec.mimeType || 'video/webm')});
      resolve({ok:true, size: window.__vcap.blob.size, type: window.__vcap.blob.type});
    };
    r.rec.onstop = finish;
    try { r.rec.stop(); } catch (e) { finish(); }
    setTimeout(finish, 15000);
  });
})()
"""

# 从页面取回 blob 的一段为 base64。大 blob 单次 evaluate 返回会截断（实测 2.8M 字符断掉），
# 故按块多次取回再在 Python 侧拼接。
_CHUNK_READ_JS = r"""
(() => {
  const b = window.__vcap && window.__vcap.blob;
  if (!b) return null;
  return new Promise((resolve) => {
    const fr = new FileReader();
    fr.onloadend = () => resolve((fr.result || '').split(',')[1] || null);
    fr.onerror = () => resolve(null);
    fr.readAsDataURL(b.slice(__START__, __END__));
  });
})()
"""


def capture_video_stream(
    page: Page,
    out_path: str | Path,
    duration: float | None = None,
    video_selector: str = "video",
) -> dict[str, Any]:
    """播放中顺便捕获正在播放的视频音视频流，落盘为 WebM（不发额外网络请求）。

    Args:
        page: 目标页正在播放视频的 Playwright 页面。
        out_path: 输出文件路径（建议 .webm）。
        duration: 捕获秒数；None 时用视频自身时长（上限 120 秒）。
        video_selector: 定位视频元素的 CSS 选择器。

    Returns:
        dict: {"path", "duration_s", "size_bytes", "mime"}。

    Raises:
        RuntimeError: 页面没有视频 / 初始化失败 / 无法确定时长。
    """
    setup = _CAPTURE_SETUP_JS.replace("__SEL__", video_selector)
    init = page.evaluate(setup)
    if not isinstance(init, dict) or not init.get("ok"):
        raise RuntimeError(f"播放中捕获初始化失败: {init}")

    if duration is None:
        duration = float(init.get("duration") or 0)
        if duration <= 0:
            raise RuntimeError("无法获取视频时长，请用 duration 参数显式指定捕获秒数")
        duration = min(duration + 1.0, 120.0)

    page.wait_for_timeout(int(duration * 1000))
    stop = page.evaluate(_CAPTURE_STOP_JS)
    if not isinstance(stop, dict) or not stop.get("ok"):
        raise RuntimeError(f"停止捕获失败: {stop}")

    # 分块取回 base64 并拼接
    total = int(stop.get("size") or 0)
    if total <= 0:
        raise RuntimeError("捕获结果为空（size=0）")
    chunk = 768 * 1024
    buf = bytearray()
    start = 0
    while start < total:
        end = min(total, start + chunk)
        js = _CHUNK_READ_JS.replace("__START__", str(start)).replace("__END__", str(end))
        b64 = page.evaluate(js)
        if not b64:
            raise RuntimeError(f"分块取回失败 @{start}")
        buf += base64.b64decode(b64 + "=" * (-len(b64) % 4))
        start = end

    raw = bytes(buf)
    out = Path(out_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(raw)

    return {
        "path": str(out),
        "duration_s": round(float(duration), 2),
        "size_bytes": len(raw),
        "mime": stop.get("type", "video/webm"),
    }
