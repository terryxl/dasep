"""PaddleOCR 文字识别封装（纯传统 OCR，不做大模型推理、不脑补文字）。

- 中文支持好，返回文字 + 置信度；
- 兼容 PaddleOCR 2.x（``engine.ocr()``）与 3.x（``engine.predict()``）两套 API；
- 模型首次调用会自动下载，需保证网络可用；
- 引擎懒加载：未安装 paddle 时仅 import 本模块不报错，调用 ``recognize`` 时才提示安装。

用法示例::

    from helper.ocr import recognize, recognize_text

    lines = recognize("roi.png", lang="ch")          # list[OcrLine]（含 text/score/box）
    text = recognize_text("roi.png", lang="ch")      # 按阅读顺序拼接成字符串
"""
from __future__ import annotations

import dataclasses
import logging
import os
import threading
from pathlib import Path
from typing import Any, Sequence

import numpy as np

logger = logging.getLogger(__name__)

_ENGINE_CACHE: dict[tuple[str, bool, str], Any] = {}
_ENGINE_LOCK = threading.Lock()


@dataclasses.dataclass(frozen=True)
class OcrLine:
    """一行识别结果。box 为原图像素坐标 (x1, y1, x2, y2)。"""

    text: str
    score: float
    box: tuple[float, float, float, float]


def get_engine(lang: str = "ch", use_angle_cls: bool = True, device: str = "auto") -> Any:
    """获取（并缓存）PaddleOCR 引擎实例，首次调用会下载模型。"""
    # paddle 3.3.x 的 oneDNN（mkldnn）PIR 推理路径存在 op 转换 bug
    # （NotImplementedError: ConvertPirAttribute2RuntimeAttribute ... onednn_instruction），
    # 默认关闭 mkldnn 走标准 CPU kernel。如需开启，显式设置环境变量
    # PADDLE_PDX_ENABLE_MKLDNN_BYDEFAULT=True（paddlex 在导入时读取该开关）。
    os.environ.setdefault("PADDLE_PDX_ENABLE_MKLDNN_BYDEFAULT", "False")
    try:
        from paddleocr import PaddleOCR
    except ImportError as exc:
        raise RuntimeError(
            "未安装 PaddleOCR。请先执行: pip install paddlepaddle paddleocr\n"
            "注意：若 Python 版本较新（如 3.13），paddlepaddle 可能暂无官方 wheel，"
            "请参照 paddle 官方安装文档选择可用版本与安装源。"
        ) from exc

    key = (lang, use_angle_cls, device)
    with _ENGINE_LOCK:
        engine = _ENGINE_CACHE.get(key)
        if engine is None:
            kwargs: dict[str, Any] = {}
            if device and device != "auto":
                kwargs["device"] = device
            try:
                # 2.x 风格参数
                engine = PaddleOCR(use_angle_cls=use_angle_cls, lang=lang, show_log=False, **kwargs)
            except (TypeError, ValueError):
                # 3.x 风格（show_log 已移除，未知参数会抛 ValueError）
                try:
                    engine = PaddleOCR(use_angle_cls=use_angle_cls, lang=lang, **kwargs)
                except (TypeError, ValueError):
                    engine = PaddleOCR(lang=lang, **kwargs)
            _ENGINE_CACHE[key] = engine
        return engine


def _run_ocr(engine: Any, image: np.ndarray) -> list[OcrLine]:
    # 优先 2.x 风格 API；3.x 没有 .ocr() 时回退到 .predict()
    try:
        raw = engine.ocr(image, cls=True)
    except (AttributeError, TypeError, ValueError):
        raw = engine.predict(input=image)
    return _normalize_result(raw)


def _normalize_result(raw: Any) -> list[OcrLine]:
    """把 2.x / 3.x 的返回结构统一成 OcrLine 列表。"""
    lines: list[OcrLine] = []
    pages = raw if isinstance(raw, list) else [raw]
    for page in pages:
        if page is None:
            continue
        for item in _extract_items(page):
            parsed = _parse_item(item)
            if parsed is not None:
                lines.append(parsed)
    return lines


def _first_nonempty(page: dict, *keys: str) -> Any | None:
    """从 dict 中取第一个非空字段（兼容 numpy 数组字段，不能用 `or` 判真值）。"""
    for key in keys:
        if key in page:
            val = page[key]
            if val is None:
                continue
            if isinstance(val, np.ndarray) and val.size == 0:
                continue
            if isinstance(val, (list, tuple, str)) and not val:
                continue
            return val
    return None


def _extract_items(page: Any) -> list[Any]:
    """把「一页」的返回结构展开成 [(box, (text, score)), ...] 的列表。"""
    # 3.x: page 是 dict 或带 .json 的 OCRResult（含 rec_texts / rec_scores / rec_boxes）
    if isinstance(page, dict):
        texts = _first_nonempty(page, "rec_texts", "texts")
        scores = _first_nonempty(page, "rec_scores", "scores")
        boxes = _first_nonempty(page, "rec_boxes", "rec_polys", "dt_polys")
        if texts is None:
            return []
        if scores is None:
            scores = [1.0] * len(texts)
        if boxes is None:
            boxes = [None] * len(texts)
        out: list[Any] = []
        for text, score, box in zip(texts, scores, boxes):
            out.append((box, (text, score)))
        return out
    json_attr = getattr(page, "json", None)
    if json_attr is not None:
        data = json_attr if isinstance(json_attr, dict) else dict(json_attr)
        return _extract_items(data)
    # 2.x: page 是 [[box, (text, score)], ...]
    if isinstance(page, (list, tuple)):
        return [item for item in page if isinstance(item, (list, tuple)) and len(item) >= 2]
    return []


def _parse_item(item: Any) -> OcrLine | None:
    try:
        box, text_info = item[0], item[1]
        if isinstance(text_info, (list, tuple)):
            text, score = str(text_info[0]), float(text_info[1])
        else:
            text, score = str(text_info), 1.0
        if not text.strip():
            return None
        return OcrLine(text=text.strip(), score=score, box=_box_to_xyxy(box))
    except Exception:
        return None


def _box_to_xyxy(box: Any) -> tuple[float, float, float, float]:
    """把多边形四点 / (x1,y1,x2,y2) / (x1,y1,w,h) 统一成 (x1,y1,x2,y2)。"""
    if box is None:
        return (0.0, 0.0, 0.0, 0.0)
    try:
        # 判断是否为「四点多边形」（每个元素本身是 [x, y]）；
        # 注意不能用 bool(box)（numpy 多元素数组的真值判断会抛 ValueError）
        is_poly = len(box) > 0 and isinstance(box[0], (list, tuple, np.ndarray))
        if isinstance(box, (list, tuple, np.ndarray)) and len(box) == 4 and not is_poly:
            vals = [float(v) for v in box]
            x1, y1, x2, y2 = vals
            # 兼容部分版本返回 (x1, y1, w, h)
            if x2 <= x1 and y2 <= y1:
                x2, y2 = x1 + x2, y1 + y2
            return (x1, y1, x2, y2)
        pts = np.asarray(box, dtype=float).reshape(-1, 2)
        return (
            float(pts[:, 0].min()),
            float(pts[:, 1].min()),
            float(pts[:, 0].max()),
            float(pts[:, 1].max()),
        )
    except Exception:
        return (0.0, 0.0, 0.0, 0.0)


def sort_lines(lines: list[OcrLine], mode: str = "tb") -> list[OcrLine]:
    """按阅读顺序排序：``tb`` = 自上而下、行内从左到右（默认）。"""
    if mode != "tb" or not lines:
        return lines
    ys = [(line.box[1] + line.box[3]) / 2.0 for line in lines]
    hs = [line.box[3] - line.box[1] for line in lines]
    med_h = sorted(hs)[len(hs) // 2] if hs else 8.0
    row_size = max(med_h * 0.8, 1.0)
    groups: dict[int, list[OcrLine]] = {}
    for line, yc in zip(lines, ys):
        groups.setdefault(round(yc / row_size), []).append(line)
    ordered: list[OcrLine] = []
    for key in sorted(groups):
        ordered.extend(sorted(groups[key], key=lambda line: line.box[0]))
    return ordered


def recognize(
    image: str | Path | np.ndarray,
    lang: str = "ch",
    use_angle_cls: bool = True,
    device: str = "auto",
    engine: Any | None = None,
    min_score: float = 0.0,
    sort: str = "tb",
) -> list[OcrLine]:
    """识别图片中的文字。

    Args:
        image: 图片路径或 cv2 的 ndarray（BGR）。
        lang: 语言，默认 "ch"（中文）。
        use_angle_cls: 是否启用方向分类（倾斜文字更稳，略增耗时）。
        device: 运行设备，"auto" / "cpu" / "gpu"。
        engine: 复用已有引擎实例（避免重复加载模型）。
        min_score: 置信度过滤阈值（低于该值的行丢弃）。
        sort: 输出排序，"tb" = 自上而下；传空字符串则不排序（按检测顺序）。

    Returns:
        list[OcrLine]。
    """
    if isinstance(image, (str, Path)):
        import cv2

        img = cv2.imread(str(image))
        if img is None:
            raise FileNotFoundError(f"无法读取图片: {image}")
    else:
        img = image

    ocr_engine = engine or get_engine(lang=lang, use_angle_cls=use_angle_cls, device=device)
    lines = _run_ocr(ocr_engine, img)
    if min_score > 0:
        lines = [line for line in lines if line.score >= min_score]
    return sort_lines(lines, mode=sort)


def recognize_text(*args: Any, **kwargs: Any) -> str:
    """识别并拼接成文本（按阅读顺序换行）。参数同 :func:`recognize`。"""
    lines = recognize(*args, **kwargs)
    return "\n".join(line.text for line in lines)
