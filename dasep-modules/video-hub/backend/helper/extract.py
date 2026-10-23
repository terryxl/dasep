"""统一编排：把「抓取 → 截图 → 裁剪 → OCR → 录音」串成一条链路，返回最终 JSON 对象。

设计意图（为后续工作流调度准备）：
- 每个阶段都是 helper 包里的独立可调用函数，可在 Prefect 里各自做成 task 编排：
    阶段1 抓取/截图   -> helper.capture（screenshot_url / connect / pick_page）
    阶段2 图片处理/裁剪 -> helper.roi（save_roi / crop_roi）
    阶段3 文字识别      -> helper.ocr（recognize）
    阶段4 录音          -> helper.record（record_page_audio）
  extract_media 只是把这几步串起来并归一化成一份 JSON，方便上层直接消费。
- 截图与录音需要共享同一个打开的 CDP 连接（录音要在页面内拿音频流），所以这两步在
  extract_media 内部同一个 ``with connect(...)`` 里完成；裁剪 / OCR 在连接关闭后
  基于落盘的图片文件离线进行。

用法::

    from helper.extract import extract_media, load_platforms
    data = extract_media("douyin", out_dir="out", record_duration=10)
    print(data)          # 最终 JSON 对象
"""
from __future__ import annotations

import datetime
import json
import os
import pathlib
from typing import Any, Iterable

from . import record as record_mod
from . import capture as capture_mod
from .asr import transcribe
from .browser import DEFAULT_CDP_PORT, BrowserHandle, ensure_browser
from .capture import connect, pick_page, screenshot_page
from .ocr import recognize
from .roi import save_roi

try:
    from PIL import Image
except Exception:  # OCR 依赖 opencv，PIL 仅用于拿截图尺寸，没有则跳过定位缩放
    Image = None

# auto 包根目录（E:\\Project\\hot-prompt\\auto），用于动态输出目录
AUTO_ROOT = pathlib.Path(__file__).resolve().parents[2]

DEFAULT_CONFIG = pathlib.Path(__file__).resolve().parent / "platforms.json"

# 默认截图前执行的 JS：尽力关掉登录弹窗并让视频起播。
# 注意：不要给 video 设 muted，否则录音会录到静音；无手势自动起播由浏览器启动参数保证。
DEFAULT_JS = (
    "(() => {"
    "  try { document.querySelector('[class*=\"login\"]')?.remove(); } catch (e) {}"
    "  try { const v = document.querySelector('video'); if (v && v.paused) v.play(); } catch (e) {}"
    "})()"
)


def load_platforms(config_path: str | pathlib.Path | None = None) -> dict:
    """读取平台/区域配置文件，返回 {平台: {...}}。"""
    path = pathlib.Path(config_path) if config_path else DEFAULT_CONFIG
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def get_platform_config(platform: str, config_path: str | pathlib.Path | None = None) -> dict:
    """按平台名取配置（含 url 与 regions）。"""
    platforms = load_platforms(config_path)
    if platform not in platforms:
        raise KeyError(f"未知平台 '{platform}'，可选: {', '.join(platforms)}")
    return platforms[platform]


def _resolve_region_names(regions: Any, cfg_regions: dict) -> list[str]:
    if regions is None:
        return list(cfg_regions)
    if isinstance(regions, str):
        names = [n.strip() for n in regions.split(",") if n.strip()]
    elif isinstance(regions, Iterable):
        names = list(regions)
    else:
        raise TypeError(f"regions 参数类型不支持: {type(regions)}")
    unknown = [n for n in names if n not in cfg_regions]
    if unknown:
        raise ValueError(f"未知区域 {unknown}；可选: {', '.join(cfg_regions)}")
    return names


def default_out_dir(platform: str, base: str | pathlib.Path | None = None) -> pathlib.Path:
    """动态输出目录：默认 ``<auto>/temp/<platform>``（可配环境变量 HOT_OUT_BASE 覆盖）。

    结果/截图/裁剪图/音频/文字JSON 都落到这里。
    """
    b = pathlib.Path(base) if base else pathlib.Path(os.getenv("HOT_OUT_BASE", AUTO_ROOT / "temp"))
    return b / platform


def _load_platform_adapter(platform: str) -> Any | None:
    """按平台名动态加载平台适配器模块（如 ``helper.douyin``）。

    适配器可选实现：prepare_page / fetch_meta_page / fetch_comments_page / locate_region。
    平台还没有适配器时返回 None，链路退化为通用流程（仅截图 + 归一化 ROI + OCR）。
    """
    try:
        import importlib

        return importlib.import_module(f"{__package__}.{platform}")
    except Exception:
        return None


def _located_box_to_shot(
    loc: dict[str, Any], shot_size: tuple[int, int]
) -> tuple[int, int, int, int] | None:
    """把 DOM 定位框（CSS 像素 + 视口尺寸 vw/vh）换算成截图绝对像素框。"""
    if not loc or Image is None:
        return None
    try:
        x1, y1, x2, y2 = loc["x1"], loc["y1"], loc["x2"], loc["y2"]
        vw, vh = loc.get("vw") or 1920, loc.get("vh") or 1080
        sw, sh = shot_size
        sx, sy = sw / vw, sh / vh
        box = (int(x1 * sx), int(y1 * sy), int(x2 * sx), int(y2 * sy))
        box = (
            max(0, box[0]),
            max(0, box[1]),
            min(sw, box[2]),
            min(sh, box[3]),
        )
        if box[2] <= box[0] or box[3] <= box[1]:
            return None
        return box
    except Exception:
        return None


def _run_extraction(
    platform: str = "douyin",
    url: str | None = None,
    out_dir: str | pathlib.Path = "out",
    regions: Any = None,
    config_path: str | pathlib.Path | None = None,
    handle: BrowserHandle | None = None,
    cdp_port: int = DEFAULT_CDP_PORT,
    browser: str | None = None,
    wait_ms: int = 8000,
    js: str | None = DEFAULT_JS,
    scale: float = 2.0,
    ocr_kwargs: dict | None = None,
    record_audio: bool = True,
    record_duration: float | None = None,
    record_video_selector: str = "video",
    asr: bool = True,
    model_size: str = "base",
    asr_language: str | None = "zh",
    close_browser: bool = True,
    fetch_cover: bool = True,
    fetch_meta: bool = True,
    fetch_comments: bool = True,
    fetch_video: bool = False,
    comment_count: int = 10,
    dismiss_modal: bool = True,
    window_size: str | None = "1920,1080",
    viewport: tuple[int, int] | None = None,
) -> dict:
    """底层统一编排：完整跑一遍抓取流程，返回最终 JSON 对象。

    这是 extract_media（媒体版）与 extract_meta（全数据版）的公共实现，
    通过 regions / fetch_meta / fetch_comments / fetch_video 等开关裁剪功能：
    - regions=None → 平台配置的全部区域；regions=[] → 跳过区域 OCR；
    - fetch_video=True → 播放中捕获完整音视频；False → 不拿视频文件；
    - fetch_meta / fetch_comments → 是否抓结构化元数据 / 评论区。

    其余参数语义见 extract_media / extract_meta 的 docstring。
    """
    cfg = get_platform_config(platform, config_path)
    url = url or cfg.get("url")
    if not url:
        raise ValueError(f"平台 '{platform}' 没有配置 url，请传入 url 参数或在配置文件里补 url")

    cfg_regions = cfg.get("regions") or {}
    region_names = _resolve_region_names(regions, cfg_regions)
    # regions=[]（显式传空）表示跳过区域 OCR；None 表示平台配置的全部区域

    out = pathlib.Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)

    # viewport 未显式给出时，从 window_size（如 "1920,1080"）解析，用于截图前放大视口
    if viewport is None and window_size:
        try:
            w, h = str(window_size).split(",")
            viewport = (int(w), int(h))
        except Exception:
            viewport = None

    # ---------- 阶段1：抓取/截图 + 阶段4：录音（需要共享同一 CDP 连接） ----------
    own_handle = handle is None
    if own_handle:
        handle = ensure_browser(port=cdp_port, prefer=browser, window_size=window_size)

    shot_path = out / "shot.png"
    audio_info: dict[str, Any] | None = None
    adapter: Any | None = None
    located_boxes: dict[str, dict] = {}
    page = None
    try:
        with connect(handle) as b:
            if url:
                try:
                    page = b.new_page()
                except Exception:
                    page = pick_page(b)
                page.goto(url, wait_until="domcontentloaded", timeout=20_000)
            else:
                page = pick_page(b)
            # 平台适配器（douyin 等）：页面准备 + meta + 评论 + 区域 DOM 定位。
            # 先加载适配器，再决定是否跑通用 js：已有适配器的平台（其 prepare_page
            # 自行负责关弹窗/起播等页面准备），通用 DEFAULT_JS 冗余甚至有害
            # （如快手 `[class*="login"]`.remove 会误伤右侧栏，导致 meta 取空）。
            adapter = _load_platform_adapter(platform)
            located_boxes: dict[str, dict] = {}
            if js and not (adapter and hasattr(adapter, "prepare_page")):
                page.evaluate(js)
            page.wait_for_timeout(wait_ms)

            try:
                if adapter and hasattr(adapter, "prepare_page"):
                    adapter.prepare_page(page, viewport)
                elif viewport:
                    capture_mod.widen_viewport(page, viewport[0], viewport[1])
            except Exception as exc:
                print(f"页面准备失败（忽略）: {type(exc).__name__}: {exc}")
            page.wait_for_timeout(400)
            shot_path = screenshot_page(page, shot_path)

            # 截图后、关闭连接前，用 DOM 定位各区域的像素框（供离线裁剪用）
            if adapter and hasattr(adapter, "locate_region"):
                for name in region_names:
                    try:
                        loc = adapter.locate_region(page, name)
                        if loc:
                            located_boxes[name] = loc
                    except Exception:
                        continue

            # 动态抓取视频结构化元数据（aweme detail 字段）
            meta: dict[str, Any] | None = None
            if fetch_meta:
                try:
                    if adapter and hasattr(adapter, "fetch_meta_page"):
                        meta = adapter.fetch_meta_page(page)
                except Exception as exc:
                    meta = None
                    print(f"抓取元数据失败（忽略）: {type(exc).__name__}: {exc}")

            # 抓评论区前 N 条（含置顶评论）
            comments: list[dict[str, Any]] = []
            if fetch_comments:
                try:
                    if adapter and hasattr(adapter, "fetch_comments_page"):
                        comments = adapter.fetch_comments_page(page, count=comment_count)
                except Exception as exc:
                    comments = []
                    print(f"抓取评论失败（忽略）: {type(exc).__name__}: {exc}")

            # 动态抓取视频封面：优先用 meta 里的 dynamic_cover/origin_cover（page.request 带 cookie），
            # 拿不到再用 video.poster 页面 fetch，兜底返回 None
            cover_path: pathlib.Path | None = None
            if fetch_cover:
                cover_url = (meta or {}).get("dynamic_cover") or (meta or {}).get("origin_cover") or (meta or {}).get("cover")
                try:
                    if cover_url:
                        cover_path = capture_mod.download_cover_url(page, cover_url, out / "cover.png")
                    if cover_path is None:
                        cover_path = capture_mod.download_cover_page(page, out / "cover.png")
                except Exception as exc:
                    cover_path = None
                    print(f"抓取封面失败（忽略）: {type(exc).__name__}: {exc}")

            # 可选：播放中捕获完整音视频（方案 B，默认关，用 --video 开启）。
            # 页面内 captureStream + MediaRecorder 录成 WebM：不额外发下载请求，
            # 流量与正常播放一致，最不易触发风控。需要 mp4 再转封装。
            # 注意：同一 <video> 不能既被 WebAudio 路由又 captureStream，
            # 因此捕获完整音视频时直接用其音频做 ASR，不再单独录 audio.webm。
            # 页面已由 b.new_page() 新建，元素干净，勿在此处 reload（reload 后视频
            # 不保证自动起播，captureStream 会拿不到帧）。
            video_path: pathlib.Path | None = None
            if fetch_video:
                try:
                    cap_dur = None
                    if meta and meta.get("video_duration_ms"):
                        cap_dur = float(meta["video_duration_ms"]) / 1000.0
                    cap_info = capture_mod.capture_video_stream(
                        page, out / "video.webm", duration=cap_dur
                    )
                    video_path = pathlib.Path(cap_info["path"])
                    audio_info = {
                        "path": str(video_path),
                        "duration_s": cap_info.get("duration_s"),
                        "size_bytes": cap_info.get("size_bytes"),
                        "mime": cap_info.get("mime"),
                        "captured_from": "video.webm (含音频)",
                    }
                except Exception as exc:  # 捕获失败则回退到音频单独录音
                    video_path = None
                    print(f"播放中捕获视频失败，回退纯录音: {type(exc).__name__}: {exc}")
                    if record_audio:
                        try:
                            audio_info = record_mod.record_page_audio(
                                page,
                                out / "audio.webm",
                                duration=record_duration,
                                video_selector=record_video_selector,
                            )
                        except Exception as exc2:
                            audio_info = {"path": None, "error": f"{type(exc2).__name__}: {exc2}"}

            if video_path is None and record_audio:
                try:
                    audio_info = record_mod.record_page_audio(
                        page,
                        out / "audio.webm",
                        duration=record_duration,
                        video_selector=record_video_selector,
                    )
                except Exception as exc:  # 录音失败不拖垮整条链路，记录原因即可
                    audio_info = {"path": None, "error": f"{type(exc).__name__}: {exc}"}
    finally:
        if own_handle and close_browser:
            handle.close()

    # ---------- 阶段5：语音转文字（ASR）。放在 OCR 之前，让 faster_whisper 先加载，
    # 避免与 paddle/opencv 的 DLL 在同一个进程里冲突（WinError 127） ----------
    transcript: dict[str, Any] | None = None
    if asr and audio_info and audio_info.get("path") and not audio_info.get("error"):
        try:
            transcript = transcribe(
                audio_info["path"], model_size=model_size, language=asr_language
            )
            asr_json = out / "asr.json"
            with open(asr_json, "w", encoding="utf-8") as f:
                json.dump(transcript, f, ensure_ascii=False, indent=2)
            transcript["_asr_json"] = str(asr_json)
        except Exception as exc:  # 转写失败不拖垮整条链路，记录原因即可
            transcript = {"error": f"{type(exc).__name__}: {exc}"}

    # ---------- 阶段2：裁剪 + 阶段3：OCR（连接已关闭，基于文件离线处理） ----------
    kw = {"lang": "ch", "use_angle_cls": True}
    if ocr_kwargs:
        kw.update(ocr_kwargs)

    regions_out: dict[str, dict] = {}
    shot_size: tuple[int, int] | None = None
    if Image is not None and located_boxes:
        try:
            shot_size = Image.open(shot_path).size
        except Exception:
            shot_size = None
    for name in region_names:
        rcfg = cfg_regions[name]
        keep = rcfg.get("keep")  # 兜底（归一化裁剪）时只保留含任一关键词的 OCR 行
        crop_path = out / f"roi_{name}.png"
        loc = located_boxes.get(name)
        use_located = False
        if loc is not None and shot_size is not None:
            abs_box = _located_box_to_shot(loc, shot_size)
            if abs_box is not None:
                save_roi(shot_path, abs_box, crop_path, scale=rcfg.get("scale", scale))
                use_located = True
        if not use_located:
            # DOM 定位不可用时回退到 platforms.json 的归一化坐标
            save_roi(shot_path, {"normalized": rcfg["box"]}, crop_path, scale=rcfg.get("scale", scale))
        lines = recognize(crop_path, **kw)
        if keep and not use_located:
            kws = [k.lower() for k in keep]
            lines = [l for l in lines if any(k in l.text.lower() for k in kws)]
        regions_out[name] = {
            "note": rcfg.get("note", ""),
            "texts": [l.text for l in lines],
            "lines": [{"text": l.text, "score": round(l.score, 3)} for l in lines],
        }

    result: dict[str, Any] = {
        "platform": platform,
        "name": cfg.get("name", ""),
        "url": url,
        "captured_at": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "screenshot": str(shot_path),
        "cover": str(cover_path) if cover_path else None,
        "video": str(video_path) if video_path else None,
        "meta": meta,
        "comments": comments,
        "audio": audio_info,
        "transcript": transcript,
        "regions": regions_out,
    }

    # 结果 JSON 一并落盘
    json_path = out / "result.json"
    with open(json_path, "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)
    result["_result_json"] = str(json_path)

    # 结构化元数据单独存一份 meta.json（与 asr.json 并列，方便工作流/入库取用）
    if meta:
        meta_path = out / "meta.json"
        with open(meta_path, "w", encoding="utf-8") as f:
            json.dump(meta, f, ensure_ascii=False, indent=2)
        result["_meta_json"] = str(meta_path)

    # 评论单独存一份 comments.json（置顶评论子表数据源）
    if comments:
        comments_path = out / "comments.json"
        with open(comments_path, "w", encoding="utf-8") as f:
            json.dump(comments, f, ensure_ascii=False, indent=2)
        result["_comments_json"] = str(comments_path)
    return result


def extract_media(
    platform: str = "douyin",
    url: str | None = None,
    out_dir: str | pathlib.Path = "out",
    *,
    regions: Any = None,
    fetch_meta: bool = True,
    fetch_comments: bool = False,
    fetch_video: bool = True,
    **kw: Any,
) -> dict:
    """功能 1（媒体版）：根据视频地址获取「标题 + 视频文件 + 音频文件 + 封面 + 文字文案」。

    播放中捕获完整音视频（方案 B，默认），封面动态抓取，音频经本地 Whisper 转文字。
    只做与媒体/文案相关的抓取，不跑评论区与区域 OCR；标题从 meta 取（只需标题）。

    Args:
        platform: 平台名（见 platforms.json）。
        url: 视频地址；None 用配置里的 url。
        out_dir: 输出目录。
        regions: 区域 OCR 名（媒体版默认 [] 不 OCR；如需区域识别可传区域名）。
        fetch_meta: 是否抓标题等最小元数据（默认 True，仅用于取标题）。
        fetch_comments: 媒体版默认 False。
        fetch_video: 是否播放中捕获完整音视频（默认 True）。
        **kw: 透传 _run_extraction 的其余参数（wait_ms / scale / model_size / asr 等）。

    Returns:
        dict: 含 platform/name/url/title/video/audio/cover/transcript 及落盘路径。
        video 指向 webm（含音频）或直链 mp4；audio 指向视频/音频文件；transcript 为转写结果。
    """
    return _run_extraction(
        platform=platform,
        url=url,
        out_dir=out_dir,
        regions=regions if regions is not None else [],
        fetch_meta=fetch_meta,
        fetch_comments=fetch_comments,
        fetch_video=fetch_video,
        **kw,
    )


def extract_meta(
    platform: str = "douyin",
    url: str | None = None,
    out_dir: str | pathlib.Path = "out",
    *,
    regions: Any = None,
    fetch_video: bool = False,
    **kw: Any,
) -> dict:
    """功能 2（全数据版）：根据视频地址获取「除了视频文件之外的所有数据」。

    抓取：整页截图 + 结构化元数据（meta，含标题/作者/互动/封面直链等）+ 评论区 +
    区域 OCR + 封面 + 音频录音 + 文字文案（transcript）。**不下载/捕获视频文件**。

    Args:
        platform: 平台名（见 platforms.json）。
        url: 视频地址；None 用配置里的 url。
        out_dir: 输出目录。
        regions: 区域 OCR 名，None=平台配置全部区域。
        fetch_video: 全数据版默认 False（不拿视频文件）。
        **kw: 透传 _run_extraction 的其余参数。

    Returns:
        dict: 含 platform/name/url/title/meta/comments/screenshot/cover/audio/transcript/regions。
        video 恒为 None；regions 为各区域 OCR 结果（texts/lines 带置信度）。
    """
    return _run_extraction(
        platform=platform,
        url=url,
        out_dir=out_dir,
        regions=regions,
        fetch_meta=True,
        fetch_comments=True,
        fetch_video=False,
        **kw,
    )
