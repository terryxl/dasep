#!/usr/bin/env python3
"""video-hub Python sidecar 薄入口（NDJSON over stdio）。

DSH 进程（nodejs，video-hub/backend/index.ts）按需 spawn 本脚本：写一行请求信封到 stdin，
读一行响应信封到 stdout，处理完即退出（一任务一进程，任务型能力首选）。

method（映射到 helper 已封装的两个总方法，不改 helper 原码）:
  - 'extract'  视频下载：helper.extract_media() → 标题 / 视频文件 / 音频 / 转写文字
  - 'meta'     视频信息：helper.extract_meta()  → 互动数据（点赞/评论等）/ 评论区 / 区域OCR / 转写

URL→平台按域名/特征推断（helper 只认平台名，推断逻辑在本薄入口，不落 helper）。
产物目录默认 <模块根>/<method 目录>（video-download / video-info），可用 args.outDir 覆盖。

请求信封:  {"type":"client-request","rpcId":"<uuid>","method":"extract|meta",
             "payload":{"args":{"url":"...","outDir":"..."},"context":{...}}}
响应信封:  {"type":"server-response","rpcId":"<same>","result":{"ok":true,"value":{...}}}
       或  {"type":"server-response","rpcId":"<same>","result":{"ok":false,"error":{"code","message","details"}}}
"""
from __future__ import annotations

import hashlib
import json
import pathlib
import re
import sys
import time
import traceback

# helper 包与本脚本同目录（video-hub/backend/helper）；模块根 = backend 的上一级（video-hub/）
HERE = pathlib.Path(__file__).resolve().parent
MODULE_ROOT = HERE.parent
sys.path.insert(0, str(HERE))

from helper.extract import extract_media, extract_meta  # noqa: E402

# URL → 平台名（按域名 / URL 特征推断；与 helper/platforms.json 的平台键一致）
_PLATFORM_HOSTS: list[tuple[str, tuple[str, ...]]] = [
    ("douyin", ("douyin.com", "iesdouyin.com", "v.douyin.com")),
    ("xiaohongshu", ("xiaohongshu.com", "xhslink.com")),
    ("kuaishou", ("kuaishou.com",)),
    ("bilibili", ("bilibili.com", "b23.tv", "bili2233.cn")),
    ("haokan", ("haokan.baidu.com",)),
    ("weibo", ("weibo.com", "weibo.cn")),
]

# method → 默认产物子目录（用户约定：video-hub/<cmd>）
_METHOD_DIR = {"extract": "video-download", "meta": "video-info"}

# 响应信封里丢弃超过该阈值的字符串值（防 NDJSON 单行超 DSH 64KB body 上限）；
# 大二进制（视频/音频/截图）只保留落盘路径，前端经路径拉取。
_MAX_STRING = 32 * 1024


def infer_platform(url: str) -> str:
    """按网站域名/URL 特征推断平台名；未命中抛 ValueError（[unknown_platform]）。"""
    u = (url or "").lower()
    for plat, hosts in _PLATFORM_HOSTS:
        if any(h in u for h in hosts):
            return plat
    raise ValueError(f"[unknown_platform] 无法识别平台（URL 未匹配已知平台）: {url}")


def _slug(url: str) -> str:
    """从 url 生成安全的短目录标识（host 名 + url 哈希前 10 位），用于每 URL 独立产物子目录。"""
    host = url.split("/")[2] if len(url.split("/")) > 2 else "video"
    host = re.sub(r"\W+", "_", host)
    return f"{host}_{hashlib.sha1(url.encode('utf-8')).hexdigest()[:10]}"


def _pick_out_dir(method: str, args: dict) -> str:
    """产物目录：<video-hub>/<cmd>/<slug>（每 URL 独立子目录，含落盘的 result.json）。"""
    base = args.get("outDir")
    root = pathlib.Path(base) if base else MODULE_ROOT / _METHOD_DIR.get(method, method)
    slug = _slug(args.get("url") or "")
    return str(root / slug)


def _compact(value, _depth: int = 0) -> object:
    """递归丢弃超大字符串值，保留结构（元数据 / 路径 / 文本 / 数字）。"""
    if isinstance(value, str):
        return value if len(value) <= _MAX_STRING else "[<大型数据省略，见落盘文件>]"
    if isinstance(value, dict):
        return {k: _compact(v, _depth + 1) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_compact(v, _depth + 1) for v in value]
    return value


def _run(method: str, args: dict) -> dict:
    url = args.get("url") or ""
    if not url:
        return {"ok": False, "error": {"code": "[bad_request]", "message": "缺少 url 参数"}}
    platform = infer_platform(url)
    out_dir = _pick_out_dir(method, args)
    if method == "extract":
        data = extract_media(platform=platform, url=url, out_dir=out_dir)
    elif method == "meta":
        data = extract_meta(platform=platform, url=url, out_dir=out_dir)
    else:
        return {"ok": False, "error": {"code": "[bad_method]", "message": f"未知方法 {method}"}}
    # 附加平台与产物目录，便于前端/模型直接定位；并落盘 result.json 供「素材库/历史列表」读。
    out_dir_p = pathlib.Path(out_dir)
    out_dir_p.mkdir(parents=True, exist_ok=True)
    data.setdefault("_meta", {})
    data["_meta"]["platform"] = platform
    data["_meta"]["outDir"] = str(out_dir_p)
    data["_meta"]["kind"] = method
    data["_meta"]["createdAt"] = int(time.time() * 1000)
    data["_meta"]["url"] = url
    result_file = out_dir_p / "result.json"
    with open(result_file, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    data["_meta"]["resultFile"] = str(result_file)
    return {"ok": True, "value": _compact(data)}


def _emit(rpc_id, result: dict) -> None:
    env = {"type": "server-response", "rpcId": rpc_id, "result": result}
    sys.stdout.write(json.dumps(env, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def main(argv: list[str] | None = None) -> int:
    # 一次处理一行（按需 spawn，一任务一进程）；读完即退出。
    line = sys.stdin.readline()
    if not line or not line.strip():
        return 0
    try:
        req = json.loads(line)
    except json.JSONDecodeError:
        _emit(None, {"ok": False, "error": {"code": "[bad_request]", "message": "非法请求信封"}})
        return 1
    rpc_id = req.get("rpcId")
    payload = req.get("payload") or {}
    try:
        result = _run(req.get("method"), payload.get("args") or {})
    except Exception as exc:  # noqa: BLE001
        result = {
            "ok": False,
            "error": {"code": "[internal]", "message": str(exc), "details": traceback.format_exc()},
        }
    _emit(rpc_id, result)
    return 0


if __name__ == "__main__":
    sys.exit(main())
