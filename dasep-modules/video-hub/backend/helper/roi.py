"""自定义 ROI（感兴趣区域）裁剪：左上角、底部字幕、任意 bbox。

坐标统一以「截图图像像素」为基准（x 向右、y 向下，原点在左上角）。
支持三种指定方式：

1. 预设名（常用区域，见 ``PRESETS``）::

       "top-left" / "top-center" / "center" / "bottom-subtitle"
       / "bottom-left" / "bottom-right" / "full"

2. 绝对像素: ``[x1, y1, x2, y2]``（x1<x2、y1<y2）
3. 归一化比例（0~1）: ``{"normalized": [x1, y1, x2, y2]}`` 或 ``{"fraction": [...]}``

识别前可用 ``scale`` 放大 / 缩小裁剪块（例如 1.5~3 倍放大能明显提升小字 OCR 准确率）。

用法示例::

    from helper.roi import crop_roi, save_roi

    crop = crop_roi("shot.png", "bottom-subtitle")          # 预设：底部字幕带
    crop = crop_roi("shot.png", [0, 0, 400, 200])           # 绝对像素：左上角
    save_roi("shot.png", {"normalized": [0.0, 0.0, 0.5, 0.3]}, "roi.png", scale=2.0)
"""
from __future__ import annotations

import dataclasses
from pathlib import Path
from typing import Any, Mapping, Sequence

import cv2
import numpy as np

# 预设区域（归一化坐标 x1,y1,x2,y2）。可按需自行扩展。
PRESETS: dict[str, tuple[float, float, float, float]] = {
    "full": (0.00, 0.00, 1.00, 1.00),
    "top": (0.00, 0.00, 1.00, 0.30),
    "top-left": (0.00, 0.00, 0.45, 0.35),  # 左上角（常见角标 / 标题）
    "top-center": (0.25, 0.00, 0.75, 0.30),
    "center": (0.20, 0.35, 0.80, 0.65),
    "bottom": (0.00, 0.75, 1.00, 0.98),
    "bottom-subtitle": (0.00, 0.82, 1.00, 0.98),  # 底部字幕带
    "bottom-left": (0.00, 0.82, 0.50, 0.98),
    "bottom-right": (0.50, 0.82, 1.00, 0.98),
}


@dataclasses.dataclass(frozen=True)
class Roi:
    """图像像素坐标系下的矩形区域（x 向右、y 向下）。"""

    x1: float
    y1: float
    x2: float
    y2: float

    def __post_init__(self) -> None:
        if self.x2 <= self.x1 or self.y2 <= self.y1:
            raise ValueError(
                f"ROI 必须满足 x1<x2 且 y1<y2，收到 ({self.x1},{self.y1},{self.x2},{self.y2})"
            )

    @property
    def width(self) -> float:
        return self.x2 - self.x1

    @property
    def height(self) -> float:
        return self.y2 - self.y1

    def to_tuple(self) -> tuple[int, int, int, int]:
        return int(round(self.x1)), int(round(self.y1)), int(round(self.x2)), int(round(self.y2))

    def clamp(self, width: int, height: int) -> Roi:
        """把 ROI 限制在图像范围内（越界部分截断；完全在界外则抛错）。"""
        x1 = max(0.0, min(self.x1, float(width)))
        y1 = max(0.0, min(self.y1, float(height)))
        x2 = max(0.0, min(self.x2, float(width)))
        y2 = max(0.0, min(self.y2, float(height)))
        if x2 <= x1 or y2 <= y1:
            raise ValueError(f"ROI 与图像 ({width}x{height}) 无交集: {self}")
        return Roi(x1, y1, x2, y2)

    def __str__(self) -> str:  # pragma: no cover - 仅便于打印
        return f"Roi(x1={self.x1}, y1={self.y1}, x2={self.x2}, y2={self.y2})"


def parse_roi(spec: Any, width: int, height: int) -> Roi:
    """把预设名 / 绝对像素 / 归一化坐标解析成图像像素 ROI（自动做边界钳制）。"""
    if isinstance(spec, Roi):
        return spec.clamp(width, height)

    if isinstance(spec, str):
        name = spec.strip().lower()
        if name not in PRESETS:
            raise ValueError(f"未知 ROI 预设 '{spec}'，可选: {', '.join(sorted(PRESETS))}")
        fx1, fy1, fx2, fy2 = PRESETS[name]
        return Roi(fx1 * width, fy1 * height, fx2 * width, fy2 * height).clamp(width, height)

    if isinstance(spec, Mapping):
        if len(spec) != 1:
            raise ValueError("归一化 ROI 需形如 {'normalized': [x1, y1, x2, y2]}，值均为 0~1")
        key, values = next(iter(spec.items()))
        if key not in ("normalized", "fraction", "norm"):
            raise ValueError(f"未知 ROI 格式 '{key}'，仅支持 normalized / fraction")
        return _from_values(values, width, height, normalized=True)

    if isinstance(spec, Sequence) and not isinstance(spec, (str, bytes, bytearray)):
        return _from_values(spec, width, height, normalized=False)

    raise TypeError(
        f"无法解析 ROI 规格: {spec!r}（支持预设名 / [x1,y1,x2,y2] / {{'normalized': [...]}}）"
    )


def _from_values(values: Sequence[Any], width: int, height: int, *, normalized: bool) -> Roi:
    if len(values) != 4:
        raise ValueError(f"ROI 需要 4 个值 (x1,y1,x2,y2)，收到 {len(values)} 个: {values}")
    try:
        v = [float(x) for x in values]
    except (TypeError, ValueError) as exc:
        raise ValueError(f"ROI 值必须是数字: {values}") from exc
    for x in v:
        if x < 0:
            raise ValueError(f"ROI 坐标不能为负: {values}")
    if normalized:
        for x in v:
            if x > 1.0:
                raise ValueError(f"归一化坐标必须位于 0~1: {values}")
        v = [v[0] * width, v[1] * height, v[2] * width, v[3] * height]
    return Roi(*v).clamp(width, height)


def load_image(image: str | Path | np.ndarray) -> np.ndarray:
    """读取图片（BGR ndarray 直接返回；路径则用 cv2 读取）。"""
    if isinstance(image, np.ndarray):
        return image
    img = cv2.imread(str(image))
    if img is None:
        raise FileNotFoundError(f"无法读取图片: {image}")
    return img


def crop_roi(image: str | Path | np.ndarray, spec: Any, scale: float | None = None) -> np.ndarray:
    """按 ROI 裁剪图像，可选放大。``scale>1`` 用于提升 OCR 小字识别率。"""
    img = load_image(image)
    height, width = img.shape[:2]
    roi = parse_roi(spec, width, height)
    x1, y1, x2, y2 = roi.to_tuple()
    cropped = img[y1:y2, x1:x2]
    if cropped.size == 0:
        raise ValueError(f"裁剪结果为空: ROI={roi} 图像={width}x{height}")
    if scale is not None:
        if scale <= 0:
            raise ValueError("scale 必须大于 0")
        if scale != 1.0:
            new_w = max(1, int(round(cropped.shape[1] * scale)))
            new_h = max(1, int(round(cropped.shape[0] * scale)))
            interp = cv2.INTER_AREA if scale < 1.0 else cv2.INTER_CUBIC
            cropped = cv2.resize(cropped, (new_w, new_h), interpolation=interp)
    return cropped


def save_roi(
    image: str | Path | np.ndarray,
    spec: Any,
    out_path: str | Path,
    scale: float | None = None,
) -> Path:
    """裁剪 ROI 并保存到文件。"""
    out = Path(out_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    cropped = crop_roi(image, spec, scale=scale)
    if not cv2.imwrite(str(out), cropped):
        raise RuntimeError(f"写入裁剪图失败: {out}")
    return out
