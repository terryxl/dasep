#!/usr/bin/env python3
"""启动脚本：调用统一的总方法 helper.extract.extract_media，跑完整条抓取链路并输出最终 JSON。

链路（每个阶段都是 helper 包里可独立调用的函数，后续可交给工作流调度器编排）::

    1 抓取/截图   helper.capture   真实浏览器 CDP 截图（窗口被遮挡不受影响）
    2 图片处理     helper.roi       按平台配置区域 ROI 裁剪
    3 文字识别     helper.ocr       PaddleOCR（纯传统 OCR，不用大模型）
    4 录音         helper.record    页面内 MediaRecorder 录视频声音（供后续 ASR）

本脚本只是 extract_media 的薄封装：解析命令行参数，调用统一方法，把返回的 JSON 打印出来。

编程式使用（暴露的总方法）::

    import sys
    sys.path.insert(0, r"E:\\Project\\hot-prompt\\auto\\src")
    from helper.extract import extract_media

    data = extract_media("douyin", out_dir="out", record_duration=10)
    print(data["regions"])            # 各区域提取的字段与值
    print(data["audio"])              # 录音信息（供 ASR）

命令行用法（在 auto/src/helper 下运行）::

    python start.py --list                     # 列出所有平台和区域
    python start.py                            # 默认抓 douyin（截图+区域OCR+录音）
    python start.py --no-record                # 只截图+OCR，不录音
    python start.py --record-duration 10       # 只录 10 秒
    python start.py --platform douyin --url <链接>
    python start.py --rois author_info,bottom_data
    python start.py --wait-ms 10000 --scale 3.0 --out-dir out
"""
from __future__ import annotations

import argparse
import json
import pathlib
import sys

# 让本脚本能直接 import 到 auto/src 下的 helper 包（脚本所在目录的上一级）
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent))

# 统一的总方法：跑完整链路并返回最终 JSON 对象（提取的字段与值）
from helper.extract import (
    default_out_dir,
    extract_media,
    extract_meta,
    load_platforms,
)

DEFAULT_PLATFORM = "douyin"


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="按平台配置对视频页面截图+区域OCR+录音+转写，输出最终 JSON")
    p.add_argument("--config", default=None, help="平台/区域配置文件（默认 helper/platforms.json）")
    p.add_argument("--platform", default=DEFAULT_PLATFORM, help=f"要抓取的平台（默认 {DEFAULT_PLATFORM}）")
    p.add_argument("--mode", choices=("media", "meta"), default="media",
                   help="抓取功能：media=标题+视频文件+音频文件+封面+文字文案（默认）；"
                        "meta=除了视频文件之外的所有数据（meta/评论/截图/区域OCR/封面/文案）")
    p.add_argument("--list", action="store_true", help="列出所有平台及其区域，然后退出")
    p.add_argument("--url", default=None, help="覆盖配置文件里的视频链接")
    p.add_argument("--out-dir", default=None,
                   help="输出目录（截图/裁剪图/音频/结果 JSON）。默认 <auto>/temp/<平台>，"
                        "可用环境变量 HOT_OUT_BASE 改基准目录")
    p.add_argument("--port", type=int, default=9222, help="浏览器 CDP 端口")
    p.add_argument("--browser", choices=("chrome", "edge"), default="chrome",
                   help="未指定时优先用哪个浏览器")
    p.add_argument("--wait-ms", type=int, default=8000, help="打开后等待毫秒数（等视频/弹幕渲染）")
    p.add_argument("--rois", default=None, help="只识别指定区域（逗号分隔，默认全部）")
    p.add_argument("--scale", type=float, default=2.0, help="OCR 前对裁剪块放大倍数（默认 2）")
    p.add_argument("--no-record", action="store_true", help="跳过录音")
    p.add_argument("--record-duration", type=float, default=None,
                   help="录音秒数（默认用视频时长，上限 120 秒）")
    p.add_argument("--no-asr", action="store_true", help="跳过语音转文字（默认转写）")
    p.add_argument("--model-size", default="base", choices=("tiny", "base", "small", "medium"),
                   help="ASR 模型大小（越大越准越慢）")
    p.add_argument("--asr-language", default="zh", help="ASR 语言，默认 zh（中文）")
    p.add_argument("--frames", action="store_true",
                   help="ASR 后按转写片段起始时间抓取视频帧（seg_<序号>_<秒>s.png，存到输出目录/frames）")
    p.add_argument("--no-cover", action="store_true", help="跳过抓取视频封面图（默认动态抓取）")
    p.add_argument("--no-meta", action="store_true", help="跳过抓取视频结构化元数据（默认动态抓取）")
    p.add_argument("--no-comments", action="store_true", help="跳过抓取评论区（默认抓前10条）")
    p.add_argument("--comment-count", type=int, default=10, help="抓取评论条数（默认10）")
    p.add_argument("--video", action="store_true",
                   help="meta 模式下无用（meta 不拿视频文件）；media 模式默认即捕获完整音视频为 WebM，"
                        "用页面内 captureStream，不发额外下载请求，风控友好")
    p.add_argument("--no-video", action="store_true",
                   help="media 模式跳过播放中捕获完整音视频（默认 media 模式捕获）")
    p.add_argument("--window-size", default="1920,1080",
                   help="自启动浏览器窗口大小（宽,高），默认 1920,1080；已附加浏览器时忽略")
    p.add_argument("--keep-open", action="store_true", help="识别后不关闭自启动的浏览器")
    return p


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)

    if args.list:
        for name, cfg in load_platforms(args.config).items():
            print(f"- {name}（{cfg.get('name', '')}）: {cfg.get('url', '')}")
            for rname, rcfg in (cfg.get("regions") or {}).items():
                print(f"    {rname}: box={rcfg['box']}  {rcfg.get('note', '')}")
        return 0

    # 动态输出目录：未指定 --out-dir 时默认 <auto>/temp/<平台>
    out_dir = args.out_dir or str(default_out_dir(args.platform))

    common = dict(
        platform=args.platform,
        url=args.url,
        out_dir=out_dir,
        config_path=args.config,
        cdp_port=args.port,
        browser=args.browser,
        wait_ms=args.wait_ms,
        scale=args.scale,
        record_audio=not args.no_record,
        record_duration=args.record_duration,
        asr=not args.no_asr,
        model_size=args.model_size,
        asr_language=args.asr_language,
        close_browser=not args.keep_open,
        fetch_cover=not args.no_cover,
        window_size=args.window_size,
    )

    if args.mode == "meta":
        # 功能 2：除了视频文件之外的所有数据（meta/评论/截图/区域OCR/封面/文案）
        data = extract_meta(
            regions=args.rois,
            comment_count=args.comment_count,
            **common,
        )
    else:
        # 功能 1：标题 + 视频文件 + 音频文件 + 封面 + 文字文案
        data = extract_media(
            regions=args.rois if args.rois else [],
            fetch_meta=not args.no_meta,
            fetch_video=not args.no_video,
            comment_count=args.comment_count,
            **common,
        )

    print("\n===== 最终 JSON（提取的字段与值）=====")
    print(json.dumps(data, ensure_ascii=False, indent=2))

    # 可选：ASR 后按转写片段起始时间抓取视频帧（片段在转写后才生成，需浏览器二次定位）
    if args.frames:
        from helper.frames import capture_segment_frames, attach_frame_paths

        transcript = data.get("transcript") or {}
        segments = transcript.get("segments") or []
        if not segments or transcript.get("error"):
            print("跳过抓帧：没有可用的转写片段（需先转写成功）", file=sys.stderr)
        else:
            frames = capture_segment_frames(
                url=data["url"],
                segments=segments,
                out_dir=pathlib.Path(out_dir) / "frames",
                cdp_port=args.port,
                browser=args.browser,
                close_browser=not args.keep_open,
            )
            data["frames"] = frames
            # 把每段起始帧路径并入对应片段（字段名 frame）
            data["transcript"]["segments"] = attach_frame_paths(segments, frames)
            json_path = pathlib.Path(out_dir) / "result.json"
            with open(json_path, "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False, indent=2)
    return 0


if __name__ == "__main__":
    sys.exit(main())
