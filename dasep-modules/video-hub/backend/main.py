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
from helper.asr import transcribe_file  # noqa: E402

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
_METHOD_DIR = {"extract": "video-download", "meta": "video-info", "local": "video-local", "image": "video-image"}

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


def _manifest_workplace() -> str:
    """读 plugin.manifest.yml 顶层 workplace（③）；未设置返回空串。"""
    mf = MODULE_ROOT / "plugin.manifest.yml"
    try:
        for line in mf.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if line.startswith("workplace:"):
                v = line.split(":", 1)[1].strip().strip('"').strip("'")
                return v
    except OSError:
        pass
    return ""


def _default_workspace_path() -> str:
    """读「设置·默认工作空间」（②）：~/.dasep/dasep-desktop/config.yml 的 defaultWorkspace.path。"""
    cfg = pathlib.Path.home() / ".dasep" / "dasep-desktop" / "config.yml"
    try:
        raw = cfg.read_text(encoding="utf-8")
        m = re.search(r"^\s*defaultWorkspace\s*:\s*\n((?:[ \t].*\n?)*)", raw, re.M)
        if not m:
            return ""
        p = re.search(r"^\s*path\s*:\s*(.*)$", m.group(1), re.M)
        if not p:
            return ""
        return p.group(1).strip().strip('"').strip("'")
    except OSError:
        return ""


def _work_root() -> pathlib.Path:
    """工作目录根（与 node 侧 resolveWorkDir 四级链对齐，作为缺省兜底）：
    ① args.outDir 已含根（node 正常必传，见 _pick_out_dir）
    ② 设置·默认工作空间 → <设置目录>/video-hub
    ③ plugin.manifest.yml 顶层 workplace
    ④ 程序安装根 → <安装根>/video-hub
    """
    default = _default_workspace_path()
    if default:
        return pathlib.Path(default) / "video-hub"
    workplace = _manifest_workplace()
    if workplace:
        return pathlib.Path(workplace)
    return MODULE_ROOT.parents[1] / "video-hub"


def _pick_out_dir(method: str, args: dict) -> str:
    """产物目录：<工作根>/<cmd>/<slug>（每 URL 独立子目录，含落盘的 result.json）。
    node 层正常必传 outDir（= 工作根/<cmd>，已按四级链解析）；此处兜底同样遵守链路。"""
    base = args.get("outDir")
    root = pathlib.Path(base) if base else _work_root() / _METHOD_DIR.get(method, method)
    slug = _slug(args.get("url") or "")
    return str(root / slug)


def _pick_local_out_dir(args: dict) -> str:
    """本地视频产物目录：<工作根>/video-local/<文件名>_<路径hash8>。"""
    path = (args.get("path") or "").strip()
    name = re.sub(r"\W+", "_", pathlib.Path(path).stem) if path else "local"
    h = hashlib.sha1(path.encode("utf-8")).hexdigest()[:8] if path else "x"
    base = args.get("outDir") or str(_work_root() / "video-local")
    return str(pathlib.Path(base) / f"{name}_{h}")


def _local_video(args: dict, out_dir: str) -> dict:
    """解析本地视频：直接读视频文件的音轨 → ASR 转写文字 + 带时间戳的分段。"""
    path = (args.get("path") or "").strip()
    if not path:
        raise ValueError("[bad_request] 缺少本地视频路径 path")
    p = pathlib.Path(path)
    if not p.exists() or not p.is_file():
        raise FileNotFoundError(f"[bad_request] 本地视频不存在: {path}")
    out_dir_p = pathlib.Path(out_dir)
    out_dir_p.mkdir(parents=True, exist_ok=True)
    # transcribe_file 用 PyAV 直接解码视频音轨，无需单独提取音频文件；落盘 asr.json。
    result = transcribe_file(
        str(p),
        out_dir_p,
        model_size=args.get("model") or "base",
        language=args.get("language") or "zh",
    )
    return {
        "title": p.name,
        "video": str(p),
        "audio": str(p),
        "transcript": result.get("text", ""),
        "segments": result.get("segments", []),
        "durationSec": result.get("duration_sec"),
        "modelSize": result.get("model_size"),
        "asrJson": result.get("_asr_json"),
    }


def _pick_image_out_dir(args: dict) -> str:
    """多图 OCR 产物目录：<video-hub>/video-image/<首图名>_<hash8>。"""
    raw = args.get("paths") or ""
    first = ""
    if isinstance(raw, str):
        lines = [l.strip() for l in raw.splitlines() if l.strip()]
        first = lines[0] if lines else ""
    elif isinstance(raw, list):
        first = str(raw[0]) if raw else ""
    name = re.sub(r"\W+", "_", pathlib.Path(first).stem) if first else "images"
    h = hashlib.sha1((first or "images").encode("utf-8")).hexdigest()[:8]
    base = args.get("outDir") or str(MODULE_ROOT / "video-image")
    return str(pathlib.Path(base) / f"{name}_{h}")


def _ocr_image(path: str) -> list[dict]:
    """用 RapidOCR（ONNX，中文好、轻量、兼容 py3.13）识别单张图片全部文字。
    支持 dataURL（浏览器拖拽无本地路径时传入的内存图片内容）。"""
    import base64 as _b64, os as _os, re as _re, tempfile as _tmp

    from rapidocr_onnxruntime import RapidOCR

    src: str = path
    tmp = None
    if isinstance(path, str) and path.startswith("data:"):
        m = _re.match(r"data:[^;]*;base64,(.*)", path, _re.S)
        if not m:
            raise ValueError("非法 dataURL 图片")
        raw = _b64.b64decode(m.group(1))
        fd, tmp = _tmp.mkstemp(suffix=".png")
        with _os.fdopen(fd, "wb") as fh:
            fh.write(raw)
        src = tmp
    try:
        engine = RapidOCR()
        result, _ = engine(str(src))
        if not result:
            return []
        return [{"text": str(line[1]), "score": round(float(line[2]), 4)} for line in result]
    finally:
        if tmp and _os.path.exists(tmp):
            try:
                _os.remove(tmp)
            except OSError:
                pass


def _run_images(args: dict, out_dir: str) -> dict:
    """多图 OCR：读取多张本地图片，识别每张的全部文字（提取所有有用信息）。"""
    raw = args.get("paths") or ""
    if isinstance(raw, str):
        paths = [p.strip() for p in raw.splitlines() if p.strip()]
    else:
        paths = [str(p) for p in (raw if isinstance(raw, list) else [])]
    if not paths:
        raise ValueError("[bad_request] 缺少图片路径 paths")
    out_dir_p = pathlib.Path(out_dir)
    out_dir_p.mkdir(parents=True, exist_ok=True)
    images: list[dict] = []
    for p in paths:
        if not (p.startswith("data:") or pathlib.Path(p).exists()):
            images.append({"path": p, "ok": False, "error": "文件不存在"})
            continue
        try:
            lines = _ocr_image(p)
            images.append({
                "path": p,
                "ok": True,
                "text": "\n".join(l["text"] for l in lines),
                "lines": lines,
            })
        except Exception as exc:
            images.append({"path": p, "ok": False, "error": f"{type(exc).__name__}: {exc}"})
    text = "\n\n".join(img.get("text", "") for img in images if img.get("ok"))
    return {"title": "图片分析", "images": images, "transcript": text}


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
    # 本地视频：无需 URL/平台，直接读文件做音轨转写与分段；单独落盘 result.json。
    if method == "local":
        out_dir = _pick_local_out_dir(args)
        data = _local_video(args, out_dir)
        out_dir_p = pathlib.Path(out_dir)
        out_dir_p.mkdir(parents=True, exist_ok=True)
        data.setdefault("_meta", {})
        data["_meta"]["platform"] = "local"
        data["_meta"]["outDir"] = str(out_dir_p)
        data["_meta"]["kind"] = "local"
        data["_meta"]["createdAt"] = int(time.time() * 1000)
        data["_meta"]["url"] = args.get("path") or ""
        result_file = out_dir_p / "result.json"
        with open(result_file, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        data["_meta"]["resultFile"] = str(result_file)
        return {"ok": True, "value": _compact(data)}

    # 多图 OCR：读取多张本地图片 → 识别全部文字（提取所有有用信息）。
    if method == "image":
        out_dir = _pick_image_out_dir(args)
        data = _run_images(args, out_dir)
        out_dir_p = pathlib.Path(out_dir)
        out_dir_p.mkdir(parents=True, exist_ok=True)
        data.setdefault("_meta", {})
        data["_meta"]["platform"] = "local"
        data["_meta"]["outDir"] = str(out_dir_p)
        data["_meta"]["kind"] = "image"
        data["_meta"]["createdAt"] = int(time.time() * 1000)
        data["_meta"]["url"] = (args.get("paths") or "") if isinstance(args.get("paths"), str) else (args.get("paths") or [])
        result_file = out_dir_p / "result.json"
        with open(result_file, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        data["_meta"]["resultFile"] = str(result_file)
        return {"ok": True, "value": _compact(data)}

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
