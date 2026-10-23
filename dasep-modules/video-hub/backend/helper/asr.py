"""本地 Whisper 语音转写（ASR）：把录好的视频声音转成文字。

基于 ``faster-whisper``（CTranslate2 加速的 OpenAI Whisper 实现）：
- 比原版 openai-whisper 快、不依赖 PyTorch，Windows CPU 本地运行更省事；
- 用 PyAV 解码音频（faster-whisper 自带），无需额外安装 ffmpeg 可执行文件；
- 模型首次调用会自动下载到缓存目录（如 ``base`` 约 145MB），需联网。

用法示例::

    from helper.asr import transcribe

    out = transcribe("audio.webm", model_size="base", language="zh")
    print(out["text"])                 # 整段转写文本
    print(out["segments"][0])          # 带时间戳的片段
"""
from __future__ import annotations

import os
import pathlib
import time
from typing import Any

# 模型下载缓存目录，可通过环境变量覆盖
_MODEL_CACHE = os.getenv("HOT_ASR_MODEL_DIR", "")

# HuggingFace 下载端点：国内默认走镜像 hf-mirror.com（直连 huggingface.co 常超时）。
# 可通过环境变量 HF_ENDPOINT（已设则保留）或 HOT_HF_ENDPOINT 覆盖。
os.environ.setdefault("HF_ENDPOINT", os.getenv("HOT_HF_ENDPOINT", "https://hf-mirror.com"))
# 镜像不支持 Xet 存储后端（cas-server.xethub.hf.co 常 401），禁用 Xet 走普通 HTTP 下载。
os.environ.setdefault("HF_HUB_DISABLE_XET", "1")


def _model_dir() -> str | None:
    return _MODEL_CACHE or None


def _decode_audio_array(path: str | pathlib.Path, sample_rate: int = 16000):
    """用 PyAV 把音频解码为 16k 单声道 float32 数组。

    不传 faster_whisper 内部 ``decode_audio`` 用的 ``metadata_errors``（当前 av 版本
    的 ``av.open`` 不接受该参数），因此这里自行解码，再直接把数组喂给模型。
    """
    import av
    import numpy as np

    container = av.open(str(path))
    stream = next((s for s in container.streams if s.type == "audio"), None)
    if stream is None:
        container.close()
        raise RuntimeError(f"音频文件里没有音轨: {path}")

    resampler = av.AudioResampler(format="fltp", layout="mono", rate=sample_rate)
    chunks: list[np.ndarray] = []
    for frame in container.decode(stream):
        for out in resampler.resample(frame):
            chunks.append(out.to_ndarray())
    container.close()

    if not chunks:
        raise RuntimeError(f"未能从音频解码出任何采样: {path}")
    arr = np.concatenate([c.ravel() for c in chunks]).astype(np.float32)
    arr = np.ascontiguousarray(arr, dtype=np.float32)
    return arr


def transcribe(
    audio_path: str | pathlib.Path,
    model_size: str = "base",
    language: str | None = "zh",
    initial_prompt: str | None = None,
    device: str = "cpu",
    compute_type: str = "int8",
    model_dir: str | None = None,
    beam_size: int = 5,
    vad_filter: bool = False,
) -> dict[str, Any]:
    """把音频文件转成文字（本地 Whisper / faster-whisper）。

    Args:
        audio_path: 音频文件路径（支持 webm/mp3/wav 等）。
        model_size: 模型大小：tiny / base / small / medium / large-v3（越大越准越慢）。
        language: 语言，默认 "zh"（中文）；传 None 自动检测。
        initial_prompt: 引导提示词。中文时默认给「以下是普通话的简体中文句子。」，
            让 Whisper 输出简体中文而不是繁体。
        device: "cpu" 或 "cuda"（本机无 GPU 则保持 cpu）。
        compute_type: "int8"（快）/ "float16" / "float32"。
        model_dir: 模型缓存目录，None 用默认（可配环境变量 HOT_ASR_MODEL_DIR）。
        beam_size: beam 搜索宽度（越大越准越慢）。
        vad_filter: 是否用 VAD 过滤静音段落。

    Returns:
        dict: {"text","language","segments","model_size","duration_sec","elapsed_sec"}。
        segments: [{"start","end","text"}]（秒级时间戳）。
    """
    from faster_whisper import WhisperModel

    if initial_prompt is None and language == "zh":
        initial_prompt = "以下是普通话的简体中文句子。"

    audio = pathlib.Path(audio_path)
    if not audio.exists():
        raise FileNotFoundError(f"音频不存在: {audio}")

    t0 = time.time()
    model = WhisperModel(
        model_size,
        device=device,
        compute_type=compute_type,
        download_root=model_dir or _model_dir(),
    )
    # 先自行解码为 16k 单声道 float32 数组，绕过 faster_whisper 内部与 av 的版本不兼容
    audio = _decode_audio_array(audio)
    segments_iter, info = model.transcribe(
        audio,
        language=language,
        initial_prompt=initial_prompt,
        beam_size=beam_size,
        vad_filter=vad_filter,
    )

    segments: list[dict[str, Any]] = []
    text_parts: list[str] = []
    for seg in segments_iter:
        segments.append({
            "start": round(float(seg.start), 2),
            "end": round(float(seg.end), 2),
            "text": seg.text.strip(),
        })
        text_parts.append(seg.text.strip())
    elapsed = round(time.time() - t0, 2)

    return {
        "text": " ".join(text_parts).strip(),
        "language": getattr(info, "language", None),
        "segments": segments,
        "model_size": model_size,
        "duration_sec": round(float(getattr(info, "duration", 0)), 2),
        "elapsed_sec": elapsed,
    }


def transcribe_file(
    audio_path: str | pathlib.Path,
    out_dir: str | pathlib.Path,
    model_size: str = "base",
    **kwargs: Any,
) -> dict[str, Any]:
    """转写并把结果落盘为 ``asr.json``，返回转写 dict（含 _asr_json 路径）。"""
    import json

    out = pathlib.Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    result = transcribe(audio_path, model_size=model_size, **kwargs)
    json_path = out / "asr.json"
    with open(json_path, "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)
    result["_asr_json"] = str(json_path)
    return result
