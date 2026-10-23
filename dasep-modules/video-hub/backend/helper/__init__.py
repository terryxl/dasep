"""浏览器截图 + ROI 裁剪 + PaddleOCR 识别的辅助工具包。

流水线：**真实浏览器（Chrome/Edge，CDP 远程调试）→ 截图 → 自定义 ROI 裁剪 → PaddleOCR 识别**。
截图走浏览器渲染层（Playwright connect_over_cdp），窗口被其他窗口覆盖也不受影响，
不使用屏幕抓图（ImageGrab / mss / pyautogui）。

安装依赖（建议在 auto/.venv 中）::

    pip install -e ".[capture]"        # playwright + opencv-python
    pip install paddlepaddle paddleocr # OCR 识别（可选，见 README 关于 Python 3.13 的说明）

快速开始::

    from helper import ensure_browser, capture_and_ocr

    handle = ensure_browser()          # 已有 CDP 则附加，否则启动原生 Chrome
    result = capture_and_ocr("https://example.com", roi="bottom-subtitle", out_dir="out")
    print(result.text)
"""
from .browser import (
    ANTI_SLEEP_FLAGS,
    DEFAULT_CDP_PORT,
    BrowserHandle,
    build_launch_command,
    cdp_alive,
    ensure_browser,
    find_browser,
    launch_browser,
    wait_for_cdp,
)
from .capture import connect, pick_page, screenshot_page, screenshot_url
from .ocr import OcrLine, get_engine, recognize, recognize_text
from .pipeline import CaptureResult, capture_and_ocr, ocr_image
from .roi import PRESETS, Roi, crop_roi, load_image, parse_roi, save_roi
from .record import record_page_audio
from .asr import transcribe, transcribe_file
from .extract import (
    DEFAULT_JS,
    DEFAULT_CONFIG,
    AUTO_ROOT,
    extract_media,
    get_platform_config,
    load_platforms,
    default_out_dir,
)

__all__ = [
    # browser
    "ANTI_SLEEP_FLAGS",
    "DEFAULT_CDP_PORT",
    "BrowserHandle",
    "build_launch_command",
    "cdp_alive",
    "ensure_browser",
    "find_browser",
    "launch_browser",
    "wait_for_cdp",
    # capture
    "connect",
    "pick_page",
    "screenshot_page",
    "screenshot_url",
    # roi
    "PRESETS",
    "Roi",
    "crop_roi",
    "load_image",
    "parse_roi",
    "save_roi",
    # ocr
    "OcrLine",
    "get_engine",
    "recognize",
    "recognize_text",
    # pipeline
    "CaptureResult",
    "capture_and_ocr",
    "ocr_image",
    # record
    "record_page_audio",
    # asr
    "transcribe",
    "transcribe_file",
    # extract
    "DEFAULT_JS",
    "DEFAULT_CONFIG",
    "AUTO_ROOT",
    "extract_media",
    "get_platform_config",
    "load_platforms",
    "default_out_dir",
]
