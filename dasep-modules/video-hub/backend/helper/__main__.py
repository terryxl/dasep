"""命令行演示 / 手动验证入口。

示例（在 auto/src 目录下执行，或先 ``pip install -e .``）::

    # 只启动浏览器（用于首次手动登录；启动后窗口会一直开着，登录态会持久化）
    python -m helper --browser-only

    # 打开网页、截图底部字幕、OCR 识别
    python -m helper --url https://example.com --roi bottom-subtitle --out-dir out

    # 视频页：截图前执行 JS 播放视频，多等几秒再截
    python -m helper --url <视频页> --roi bottom-subtitle \
        --js "document.querySelector('video')?.play()" --wait-ms 5000

    # 对已有图片直接裁剪 + OCR（不启动浏览器）
    python -m helper --image shot.png --roi top-left --out-dir out --scale 2.0
"""
from __future__ import annotations

import argparse
import json
import sys
from typing import Any

from .browser import DEFAULT_CDP_PORT, build_launch_command, ensure_browser
from .pipeline import capture_and_ocr, ocr_image
from .roi import PRESETS


def _coerce_roi(spec: str) -> Any:
    """预设名原样返回；JSON 数组/对象解析为坐标；否则原样交给 parse_roi 报错。"""
    s = spec.strip()
    if s.lower() in PRESETS:
        return s.lower()
    try:
        return json.loads(s)
    except json.JSONDecodeError:
        return spec


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="真实浏览器 CDP 截图 + ROI 裁剪 + PaddleOCR 识别（不用大模型）"
    )
    parser.add_argument("--browser-only", action="store_true", help="只启动/附加浏览器，不截图不识别（先登录用）")
    parser.add_argument("--url", help="要打开并截图的网页；缺省则截取浏览器当前页面")
    parser.add_argument("--image", help="对已有图片直接裁剪+OCR（不启动浏览器）")
    parser.add_argument(
        "--roi",
        default="bottom-subtitle",
        help=(
            "裁剪区域：预设名（top-left/top-center/center/bottom-subtitle/bottom-left/"
            "bottom-right/full）或 [x1,y1,x2,y2] 或 {\"normalized\":[...]}，默认 bottom-subtitle"
        ),
    )
    parser.add_argument("--out-dir", default="out", help="输出目录（默认 ./out）")
    parser.add_argument("--port", type=int, default=DEFAULT_CDP_PORT, help=f"CDP 端口（默认 {DEFAULT_CDP_PORT}）")
    parser.add_argument("--browser", choices=("chrome", "edge"), default="chrome", help="自动探测时优先的浏览器")
    parser.add_argument("--wait-ms", type=int, default=1500, help="导航后等待毫秒数")
    parser.add_argument("--js", help="截图前执行的 JS，如播放视频的表达式")
    parser.add_argument("--full-page", action="store_true", help="整页长截图（默认只截视口）")
    parser.add_argument("--scale", type=float, help="OCR 前对裁剪块放大倍数（>1 提升小字识别率）")
    parser.add_argument("--keep-open", action="store_true", help="截图后不关闭自启动的浏览器")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    roi = _coerce_roi(args.roi)

    if args.browser_only:
        handle = ensure_browser(port=args.port, prefer=args.browser)
        print(f"浏览器已就绪: {handle.endpoint}")
        print(f"之后附加方式: python -m helper --url <URL> --port {args.port} [--roi ...]")
        if handle.attached:
            print("（附加到已有实例，由你自行管理关闭）")
        else:
            print(f"user-data-dir: {handle.user_data_dir}（登录 cookie 持久化于此）")
            print("手动启动等价命令：")
            print(build_launch_command(port=args.port, prefer=args.browser))
            print("（该窗口保持打开供你登录；完成后可直接关掉窗口，或留着复用）")
        return 0

    if args.image:
        result = ocr_image(
            args.image,
            roi=roi,
            out_dir=args.out_dir,
            scale=args.scale,
        )
        print(f"裁剪图: {result.crop_path}")
    else:
        result = capture_and_ocr(
            url=args.url,
            roi=roi,
            out_dir=args.out_dir,
            cdp_port=args.port,
            full_page=args.full_page,
            wait_ms=args.wait_ms,
            js=args.js,
            scale=args.scale,
            close_browser=not args.keep_open,
        )
        print(f"截图: {result.screenshot_path}")
        print(f"裁剪图: {result.crop_path}")

    print(f"识别文本（{len(result.lines)} 行）:")
    for line in result.lines:
        print(f"  [{line.score:.3f}] {line.text}")
    return 0


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
