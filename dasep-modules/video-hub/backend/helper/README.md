# helper — 浏览器截图 + ROI 裁剪 + PaddleOCR 识别

把「真实浏览器页面 → 截图 → 裁剪自定义区域 → 识别文字」做成一条纯传统 OCR 的辅助链路，
**全程不用大模型**。

## 核心思路

```
手动/程序化启动原生 Chrome/Edge（--remote-debugging-port=9222，防休眠参数）
   → Playwright connect_over_cdp 附加（截图来自渲染层，窗口被盖住也不受影响）
   → OpenCV 按自定义 ROI 裁剪（左上角 / 底部字幕 / 任意 bbox）
   → PaddleOCR 识别裁剪区域文字（返回文本 + 置信度）
```

**为什么不屏幕抓图**：ImageGrab / mss / pyautogui 抓的是屏幕像素，窗口被其他窗口
覆盖时抓到的是遮挡画面；CDP 截图取自浏览器渲染管线，与遮挡无关。

## 模块分工

| 文件 | 职责 |
| --- | --- |
| `browser.py` | 查找 / 启动 / 附加 Chrome、Edge；防休眠防黑屏启动参数；独立 profile（登录 cookie 持久化） |
| `capture.py` | Playwright `connect_over_cdp` 附加 + 页面截图（视口 / 整页）、导航、执行 JS（播放视频） |
| `roi.py` | ROI 解析与裁剪：预设名 / 绝对像素 / 归一化坐标；可选放大（提升小字识别率） |
| `ocr.py` | PaddleOCR 封装：兼容 2.x / 3.x API，返回 text / score / box，按阅读顺序排序 |
| `pipeline.py` | 一键链路 `capture_and_ocr()`；离线 `ocr_image()` |
| `record.py` | 页面内 MediaRecorder 录制视频声音（供 ASR），走渲染音频、不依赖声卡回环 |
| `extract.py` | **统一编排总方法** `extract_media()`：串起抓取→截图→裁剪→OCR→录音，返回最终 JSON |
| `start.py` | 配置驱动启动脚本：调 `extract_media`，按平台（`platforms.json`）抓取并打印 JSON |
| `platforms.json` | 平台 / 区域配置（box 为归一化坐标 `[x1,y1,x2,y2]`），新增平台只需加一条 |
| `__main__.py` | 命令行入口（`python -m helper`） |

各阶段已拆成可独立调用的函数，方便后续交给工作流调度器（如 Prefect）分别编排：
`capture`（抓取/截图）、`roi`（图片处理/裁剪）、`ocr`（文字识别）、`record`（录音）。

## 安装

```bash
cd auto
.venv\Scripts\activate          # 或先创建虚拟环境
pip install playwright opencv-python
pip install paddlepaddle paddleocr
```

- 附加到真实浏览器时**不需要** `playwright install chromium`（不下载 Playwright 自带浏览器）；
- PaddleOCR 模型首次调用会自动下载（检测 + 识别 + 方向分类模型），需联网；
- **paddle 3.3.x 的 oneDNN 说明**：该版本 mkldnn PIR 推理路径在部分环境有 op 转换 bug
  （`NotImplementedError: ConvertPirAttribute2RuntimeAttribute`）。helper 默认通过环境变量
  `PADDLE_PDX_ENABLE_MKLDNN_BYDEFAULT=False` 关闭 mkldnn、走标准 CPU kernel；
  确需开启时显式设置 `PADDLE_PDX_ENABLE_MKLDNN_BYDEFAULT=True`；
- **Python 3.13 注意**：paddlepaddle 官方 wheel 可能滞后于最新 Python 版本，若安装失败，
  请参照 PaddlePaddle 官方安装文档选择支持的版本 / 安装源；代码本身不依赖特定版本
  （2.x / 3.x 两套 API 都已兼容）；
- **opencv 冲突注意**：paddle 会自动安装 `opencv-contrib-python`（其与 `opencv-python`
  共用 `cv2` 目录，若同时安装会互相覆盖）。两者保留其一即可：装完 paddle 后
  `pip uninstall opencv-python`，或先装 paddle 再只装 `opencv-contrib-python`。

## 快速开始

### 方式一：一键（自动启动浏览器）

```python
from helper import capture_and_ocr

result = capture_and_ocr(
    url="https://example.com",      # None 则截取浏览器当前页面
    roi="bottom-subtitle",          # 预设名 / [x1,y1,x2,y2] / {"normalized":[...]}
    out_dir="out",
    wait_ms=2000,
)
print(result.text)
```

### 方式二：手动启动浏览器（先登录，复用 cookie）

1. 用 `helper.browser.build_launch_command()` 打印出的命令，或直接：

   ```bash
   "C:\Program Files\Google\Chrome\Application\chrome.exe" \
     --remote-debugging-port=9222 \
     --user-data-dir="%USERPROFILE%\.hot-prompt_browser_profiles\profile-9222" \
     --no-first-run --no-default-browser-check \
     --disable-backgrounding-occluded-windows --disable-renderer-backgrounding \
     --disable-background-timer-throttling --disable-background-networking \
     --disable-hang-monitor \
     --disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling \
     --autoplay-policy=no-user-gesture-required
   ```

2. 在窗口里打开目标网站并登录（cookie 持久化到上面的 profile 目录，下次直接复用）；
3. 运行：

   ```bash
   python -m helper --url https://example.com --roi bottom-subtitle --out-dir out
   # 或只截当前页面（不导航）：
   python -m helper --roi bottom-subtitle --out-dir out
   ```

### 命令行示例

```bash
python -m helper --browser-only                                        # 只启动浏览器（登录用）
python -m helper --url <视频页> --roi bottom-subtitle \
    --js "document.querySelector('video')?.play()" --wait-ms 5000      # 播放视频后截底部字幕
python -m helper --image shot.png --roi top-left --out-dir out --scale 2.0   # 离线识别已有图片
```

## 统一总方法：extract_media（输出最终 JSON）

`helper.extract.extract_media` 是整条链路的统一入口，返回一份带「提取字段与值」的 JSON：

```python
import sys
sys.path.insert(0, r"E:\Project\hot-prompt\auto\src")
from helper import extract_media

data = extract_media(
    platform="douyin",          # 对应 platforms.json 里的平台
    url=None,                   # None 用配置里的 url
    out_dir="out",
    record_audio=True,          # 录制视频声音供后续 ASR
    record_duration=10,         # None 用视频时长（上限 120s）
    scale=2.0,                  # OCR 前放大倍数
)
print(data["regions"]["author_info"]["texts"])  # ["BROWN","粉丝3.6万",...]
print(data["audio"])                            # {"path","duration_s","size_bytes","mime"}
print(data)                                     # 完整 JSON，同时落盘 out/result.json
```

返回结构：

```json
{
  "platform": "douyin", "name": "抖音网页版", "url": "...",
  "captured_at": "2026-10-21 12:19:28",
  "screenshot": "out/shot.png",
  "audio": {"path": "out/audio.webm", "duration_s": 8.0, "size_bytes": 128863, "mime": "audio/webm;codecs=opus"},
  "regions": {
    "author_info": {"note": "...", "texts": ["BROWN", "粉丝3.6万"], "lines": [{"text":"BROWN","score":1.0}, ...]},
    "bottom_data": {"note": "...", "texts": [...], "lines": [...]}
  }
}
```

命令行同样支持（`start.py` 只是 `extract_media` 的薄封装）：

```bash
cd auto\src\helper
.venv\Scripts\python.exe start.py --list               # 列出所有平台和区域
.venv\Scripts\python.exe start.py                       # 默认抓 douyin（截图+OCR+录音）
.venv\Scripts\python.exe start.py --no-record           # 只截图+OCR，不录音
.venv\Scripts\python.exe start.py --record-duration 10  # 只录 10 秒
.venv\Scripts\python.exe start.py --platform douyin --url <链接>
.venv\Scripts\python.exe start.py --rois author_info,bottom_data --scale 3.0
```

## ROI 裁剪区域

坐标以截图像素为准（x 向右、y 向下）：

| 写法 | 示例 |
| --- | --- |
| 预设名 | `"top-left"` `"top-center"` `"center"` `"bottom-subtitle"` `"bottom-left"` `"bottom-right"` `"full"` |
| 绝对像素 | `[0, 0, 400, 200]`（左上角 400x200） |
| 归一化 | `{"normalized": [0.0, 0.82, 1.0, 0.98]}`（底部字幕带） |

- `bottom-subtitle` 预设 = 宽度全幅、高度 82%~98% 的底部字幕带；
- `top-left` 预设 = 左上角 45% x 35% 区域（角标 / 标题）；
- 传 `scale=2.0` 等放大倍数可明显提升小字号 OCR 准确率。

## 关键注意事项

1. **防后台黑屏**：`--disable-backgrounding-occluded-windows` 与
   `--disable-features=CalculateNativeWinOcclusion` 必须带上，否则窗口被遮挡时
   Chrome 会暂停绘制，CDP 截出来是黑屏 / 旧帧；
2. **独立 profile**：默认 `%USERPROFILE%\.hot-prompt_browser_profiles\profile-<port>`，
   不污染日常浏览器，登录态在其中持久化；
3. **端口冲突**：同一个 `user-data-dir` 若已被不带调试端口的实例占用，新实例不会
   开启 CDP——启动超时后请关闭旧实例或换 `--port`；
4. **图片内文字属于著作权保护内容**：本模块只做结构提取辅助，对外展示前请按项目
   版权规范处理（摘要提炼、禁止完整搬运原文）；
5. **录音静音注意**：`record.py` 录的是视频元素正在播放的声音。若页面没真正起播
   （如自动播放被拦、或对 video 设了 `muted`），会录到静音。helper 默认 JS 不静音、
   启动参数带 `--autoplay-policy=no-user-gesture-required` 保证无手势起播；录完可看
   `audio["size_bytes"]`，空/极小基本就是静音。
