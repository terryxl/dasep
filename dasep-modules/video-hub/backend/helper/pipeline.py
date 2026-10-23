"""一键流水线：真实浏览器 CDP 截图 → ROI 裁剪 → PaddleOCR 识别（不用大模型）。

用法示例::

    from helper.pipeline import capture_and_ocr, ocr_image

    # 一键：附加/启动浏览器 → 打开网页 → 截图 → 裁剪底部字幕 → OCR
    result = capture_and_ocr(
        url="https://example.com/video",
        roi="bottom-subtitle",
        out_dir="out",
        js="document.querySelector('video')?.play()",
        wait_ms=3000,
    )
    print(result.text)                 # 识别出的文字
    print(result.screenshot_path)      # 截图路径
    print(result.crop_path)            # 裁剪图路径

    # 离线：只对已有图片做裁剪 + OCR
    result = ocr_image("shot.png", roi="top-left", out_dir="out", scale=2.0)
"""
from __future__ import annotations

import dataclasses
from pathlib import Path
from typing import Any

from .browser import DEFAULT_CDP_PORT, BrowserHandle, ensure_browser
from .capture import screenshot_url
from .ocr import OcrLine, recognize
from .roi import crop_roi, save_roi


@dataclasses.dataclass
class CaptureResult:
    """一次截图+裁剪+识别的完整结果。"""

    screenshot_path: Path
    crop_path: Path | None
    roi: Any
    lines: list[OcrLine]
    text: str


def capture_and_ocr(
    url: str | None = None,
    roi: Any = "bottom-subtitle",
    out_dir: str | Path = ".",
    screenshot_name: str = "shot.png",
    crop_name: str = "roi.png",
    scale: float | None = None,
    cdp_port: int = DEFAULT_CDP_PORT,
    browser: BrowserHandle | None = None,
    full_page: bool = False,
    wait_ms: int = 1500,
    js: str | None = None,
    close_browser: bool = True,
    ocr_kwargs: dict[str, Any] | None = None,
    engine: Any | None = None,
) -> CaptureResult:
    """完整链路：附加/启动浏览器 → 截图 → 裁剪 ROI → OCR。

    Args:
        url: 目标网页；``None`` 表示截取浏览器当前已打开的页面（登录态由真实浏览器提供）。
        roi: 裁剪区域，见 :mod:`helper.roi`（预设名 / [x1,y1,x2,y2] / {"normalized": [...]}）。
        out_dir: 截图与裁剪图输出目录。
        scale: OCR 前对裁剪块放大倍数（>1 提升小字识别率）。
        cdp_port: 浏览器 CDP 端口（未传入 browser 时生效）。
        browser: 外部传入的 BrowserHandle；``None`` 时自动 ensure_browser（先附加后启动）。
        full_page: 是否整页长截图（默认只截视口）。
        wait_ms: 导航后等待毫秒数（页面渲染 / 视频起播）。
        js: 截图前执行的 JS（如 ``"document.querySelector('video')?.play()"``）。
        close_browser: 自启动的浏览器截图后是否关闭（附加模式不受影响；cookie 已持久化）。
        ocr_kwargs: 传给 :func:`helper.ocr.recognize` 的额外参数
            （lang / use_angle_cls / min_score / device / sort）。
        engine: 复用已有 OCR 引擎实例。

    Returns:
        CaptureResult。
    """
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    shot = out / screenshot_name
    crop = out / crop_name

    handle = browser or ensure_browser(port=cdp_port)
    try:
        _page, shot_path = screenshot_url(
            handle,
            url=url,
            out_path=shot,
            full_page=full_page,
            wait_ms=wait_ms,
            js=js,
        )
        save_roi(shot_path, roi, crop, scale=scale)
        kwargs: dict[str, Any] = {"sort": "tb"}
        if ocr_kwargs:
            kwargs.update(ocr_kwargs)
        lines = recognize(crop, engine=engine, **kwargs)
    finally:
        if browser is None and close_browser:
            handle.close()

    return CaptureResult(
        screenshot_path=shot_path,
        crop_path=crop,
        roi=roi,
        lines=lines,
        text="\n".join(line.text for line in lines),
    )


def ocr_image(
    image: str | Path,
    roi: Any = "full",
    out_dir: str | Path | None = None,
    crop_name: str = "roi.png",
    scale: float | None = None,
    ocr_kwargs: dict[str, Any] | None = None,
    engine: Any | None = None,
) -> CaptureResult:
    """对已有截图 / 图片做裁剪 + OCR（不启动浏览器）。

    Args:
        image: 图片路径。
        roi: 裁剪区域（默认整图）。
        out_dir: 裁剪图输出目录；``None`` 则不落盘，直接把裁剪块内存图喂给 OCR。
        crop_name: 裁剪图文件名。
        scale: OCR 前放大倍数。
        ocr_kwargs / engine: 同 :func:`capture_and_ocr`。

    Returns:
        CaptureResult（screenshot_path 为输入图片路径；out_dir=None 时 crop_path 为 None）。
    """
    if out_dir is not None:
        out = Path(out_dir)
        out.mkdir(parents=True, exist_ok=True)
        crop = save_roi(image, roi, out / crop_name, scale=scale)
        ocr_input: str | Path = crop
    else:
        crop = None
        ocr_input = crop_roi(image, roi, scale=scale)

    kwargs: dict[str, Any] = {"sort": "tb"}
    if ocr_kwargs:
        kwargs.update(ocr_kwargs)
    lines = recognize(ocr_input, engine=engine, **kwargs)

    return CaptureResult(
        screenshot_path=Path(image),
        crop_path=crop,
        roi=roi,
        lines=lines,
        text="\n".join(line.text for line in lines),
    )
