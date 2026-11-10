#!/usr/bin/env python3
"""openapi-forge 录制 sidecar（NDJSON 信封）。

与 video-hub 同款信封，但**生命周期不同**：录制需要浏览器长时间打开让用户登录，
因此本进程是**长驻**的，stdin 循环读多行请求，直到 `record_stop` 或 EOF 才退出。

请求: {"type":"client-request","rpcId":"<uuid>","method":"health|record_start|record_stop","payload":{"args":{...}}}
响应: {"type":"server-response","rpcId":"<same>","result":{"ok":true,"value":...}|{"ok":false,"error":{"code","message"}}}
通知: {"type":"forge-event","event":"capture"|"page","counts":{...}}   ← 进度用，node 侧可忽略

⚠️ 只旁观：不代输账号密码、不自动填表。浏览器窗口交给用户操作。
⚠️ 凭证类 header 在采集时就脱敏（值不落盘）：语料要留在工作区，不能把 token 写进文件。
"""
from __future__ import annotations

import asyncio
import json
import os
import sys
import threading
import time
import uuid
from typing import Any, Callable

__version__ = "1.0.0"

# 采集时即脱敏的 header（值一律不落盘，只留 `<redacted>`）
SENSITIVE_HEADERS = {
    "authorization",
    "proxy-authorization",
    "cookie",
    "set-cookie",
    "x-csrf-token",
    "x-xsrf-token",
    "csrf-token",
    "x-timestamp",
    "x-nonce",
    "x-sign",
    "x-signature",
}

JSON_MAX_BYTES = 256 * 1024

# ─────────────────────────────────────────────────────────────
# 浏览器：优先复用用户自己的 Chrome / Edge（CDP 附加），自带 chromium 仅兜底
#
# ★ 为什么不下载 playwright 自带 chromium（也不必打进安装包）：
#   1. 用户系统上的 Edge 是 Windows 预装，等于零前置；
#   2. 企业 SSO / 客户端证书 / 密码管理器都在原生浏览器里，换一个干净 chromium
#      会让用户重新登录一遍，还容易被风控识别成未知浏览器；
#   3. 抓的是用户日常浏览器的真实请求，比干净 profile 更接近「这系统实际怎么被调用」。
# 持久 profile 目录让登录态跨会话复用（只登录一次）。
# ─────────────────────────────────────────────────────────────

_DEFAULT_PROFILE = os.path.join(os.path.expanduser("~"), ".dasep", "openapi-forge", "browser-profile")

_NATIVE_CANDIDATES: tuple[str, ...] = (
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    os.path.join(os.environ.get("LOCALAPPDATA", ""), r"Google\Chrome\Application\chrome.exe"),
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
)

# 防后台节流：窗口被别的窗口盖住时，浏览器默认会降频渲染并延迟定时器，
# 录制期间那些请求就抓不到了。
_ANTI_THROTTLE = (
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
    "--disable-features=CalculateNativeWinOcclusion",
)


def find_native_browser() -> str | None:
    explicit = os.environ.get("DASEP_OPENAPI_FORGE_BROWSER")
    if explicit and os.path.isfile(explicit):
        return explicit
    for path in _NATIVE_CANDIDATES:
        if path and os.path.isfile(path):
            return path
    for name in ("google-chrome", "chromium", "chromium-browser", "msedge"):
        try:
            import shutil

            hit = shutil.which(name)
            if hit:
                return hit
        except Exception:
            pass
    return None


def _pick_port() -> int:
    import socket

    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    return port


def _wait_cdp(port: int, timeout: float = 45.0) -> bool:
    import urllib.request

    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/version", timeout=2) as resp:
                if resp.status == 200:
                    return True
        except Exception:
            pass
        time.sleep(0.4)
    return False


def _launch_native(exe: str, port: int, profile: str, headless: bool) -> Any:
    import subprocess

    os.makedirs(profile, exist_ok=True)
    flags = [
        f"--remote-debugging-port={port}",
        f"--user-data-dir={profile}",
        "--no-first-run",
        "--no-default-browser-check",
        *_ANTI_THROTTLE,
    ]
    if headless:
        flags.append("--headless=new")
    creationflags = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
    # GUI 进程不接管父进程 stdio，否则会拖住输出管道
    return subprocess.Popen(
        [exe, *flags],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=creationflags,
    )


def _kill_tree(pid: int) -> None:
    import subprocess

    if os.name == "nt":
        subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"], capture_output=True, check=False)
        return
    try:
        os.killpg(os.getpgid(pid), 9)
    except Exception:
        pass


def _ok(value: Any) -> dict[str, Any]:
    return {"ok": True, "value": value}


def _err(code: str, message: str) -> dict[str, Any]:
    return {"ok": False, "error": {"code": code, "message": message}}


class State:
    """跨线程共享状态。stdout 写入统一加锁，避免事件行与响应行交错。"""

    def __init__(self) -> None:
        self.out_lock = threading.Lock()
        self.loop: asyncio.AbstractEventLoop | None = None
        self.thread: threading.Thread | None = None
        self.pw = None
        self.browser = None
        self.context = None
        self.corpus_dir = ""
        self.max_body = 32 * 1024
        self.session_id = ""
        self.counts = {"exchanges": 0, "pages": 0, "bypassed": 0, "errors": 0}
        self.page_seen: set[str] = set()
        # 浏览器会话状态
        self.mode = "bundled"  # native | bundled
        self.exe = ""
        self.profile = ""
        self.port = 0
        self.proc: Any = None
        self.attached = False

    # ── 输出 ──
    def write_line(self, obj: dict[str, Any]) -> None:
        with self.out_lock:
            sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
            sys.stdout.flush()

    def emit(self, event: str) -> None:
        self.write_line({"type": "forge-event", "event": event, "counts": dict(self.counts)})

    def append(self, name: str, row: dict[str, Any]) -> None:
        path = os.path.join(self.corpus_dir, name)
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(row, ensure_ascii=False) + "\n")
            fh.flush()


S = State()

# ─────────────────────────────────────────────────────────────
# 采集
# ─────────────────────────────────────────────────────────────


def _redact_headers(headers: dict[str, str]) -> dict[str, str]:
    out: dict[str, str] = {}
    for k, v in (headers or {}).items():
        out[k] = "<redacted>" if k.lower() in SENSITIVE_HEADERS else v
    return out


def _maybe_json(text: str) -> Any:
    try:
        return json.loads(text)
    except Exception:
        return text


def _truncate(text: str) -> str:
    if text is None:
        return ""
    if len(text) > S.max_body:
        return text[: S.max_body] + f"\n…[truncated {len(text) - S.max_body} chars]"
    return text


def _attach(page: Any) -> None:
    """挂载单页的监听：请求响应 → exchanges.ndjson，导航 → pages.ndjson。"""

    async def on_response(response: Any) -> None:
        try:
            request = response.request
            if request.resource_type not in ("xhr", "fetch"):
                S.counts["bypassed"] += 1
                return

            body_text = ""
            try:
                # 只取一次 body；二进制/流式取不到就留空，不重试（会卡住）
                body_text = await response.text()
            except Exception:
                body_text = ""

            row = {
                "ts": int(time.time() * 1000),
                "method": request.method,
                "url": request.url,
                "status": response.status,
                "resourceType": request.resource_type,
                "page": page.url,
                "requestHeaders": _redact_headers(dict(request.headers)),
                "requestBody": _maybe_json(_truncate(request.post_data or "")),
                "responseHeaders": _redact_headers(dict(response.headers)),
                "responseBody": _maybe_json(body_text) if len(body_text) <= JSON_MAX_BYTES else _truncate(body_text),
            }
            S.append("exchanges.ndjson", row)
            S.counts["exchanges"] += 1
            # 每 10 条通知一次，避免事件刷屏
            if S.counts["exchanges"] % 10 == 0:
                S.emit("capture")
        except Exception:
            S.counts["errors"] += 1

    async def on_navigate(url: str) -> None:
        if not url or url.startswith("about:"):
            return
        key = f"{url}|{S.counts['pages']}"
        if url in S.page_seen:
            return
        S.page_seen.add(url)
        links: list[str] = []
        try:
            links = await page.eval_on_selector_all("a[href]", "els => els.map(e => e.href)")
        except Exception:
            links = []
        S.append("pages.ndjson", {"url": url, "ts": int(time.time() * 1000), "links": links[:200]})
        S.counts["pages"] += 1
        S.emit("page")

    def handle_navigate(frame: Any) -> None:
        try:
            if frame == page.main_frame:
                asyncio.create_task(on_navigate(frame.url))
        except Exception:
            S.counts["errors"] += 1

    page.on("response", on_response)
    page.on("framenavigated", handle_navigate)


async def _start_async(args: dict[str, Any]) -> dict[str, Any]:
    from playwright.async_api import async_playwright  # 延迟导入：health 不该依赖它

    S.corpus_dir = str(args["corpusDir"])
    S.max_body = int(args.get("maxBodyBytes") or 32 * 1024)
    os.makedirs(S.corpus_dir, exist_ok=True)

    S.pw = await async_playwright().start()

    native = None if args.get("forceBundled") else find_native_browser()
    note = ""

    if native:
        # ── 复用系统浏览器（默认路径）──
        S.mode = "native"
        S.exe = native
        S.profile = str(args.get("profileDir") or _DEFAULT_PROFILE)
        S.port = _pick_port()
        S.proc = _launch_native(native, S.port, S.profile, bool(args.get("headless")))
        if not _wait_cdp(S.port, 45.0):
            _kill_tree(S.proc.pid)
            raise RuntimeError(
                f"浏览器未在 {S.port} 端口开启 CDP。常见原因：profile 目录 {S.profile} "
                "已被一个不带 --remote-debugging-port 的实例占用。请关闭该窗口后重试。"
            )
        S.browser = await S.pw.chromium.connect_over_cdp(f"http://127.0.0.1:{S.port}")
        note = "已复用系统浏览器（登录态会持久化到 profile 目录，下次无需重登）"
    else:
        # ── 兜底：playwright 自带 chromium（需要事先 install chromium）──
        S.mode = "bundled"
        try:
            S.browser = await S.pw.chromium.launch(headless=bool(args.get("headless")))
        except Exception as exc:
            raise RuntimeError(
                f"浏览器启动失败：{exc}. 系统里没有 Chrome/Edge，且 playwright 自带浏览器未安装；"
                "可执行 `python -m playwright install chromium`（约 118MB）"
            )
        note = "未发现系统 Chrome/Edge，已回退到 playwright 自带 chromium"

    # CDP 附加时已有默认 context；新起 chromium 时为空的，各自处理
    contexts = S.browser.contexts
    S.context = contexts[0] if contexts else await S.browser.new_context(locale="zh-CN")
    for page in S.context.pages:
        _attach(page)
    S.context.on("page", _attach)

    page = S.context.pages[0] if S.context.pages else await S.context.new_page()
    target = str(args.get("targetUrl") or "")
    warn = ""
    if target:
        try:
            await page.goto(target, wait_until="domcontentloaded", timeout=60_000)
        except Exception as exc:
            # 登录页很慢 / 证书问题都不该让会话起不来：浏览器已经开着，让用户自己继续
            S.counts["errors"] += 1
            warn = f"首屏加载未完成（{type(exc).__name__}），浏览器已打开，请手动继续"

    return _ok(
        {
            "sessionId": S.session_id,
            "pid": os.getpid(),
            "mode": S.mode,
            "browser": S.exe or "playwright-chromium",
            "profile": S.profile,
            "headless": bool(args.get("headless")),
            "note": note,
            "warn": warn,
        }
    )


async def _stop_async() -> dict[str, Any]:
    counts = dict(S.counts)
    # 注意：必须包成 _ok 信封。`_run` 只负责跑协程，不替你补信封 ——
    # 少这一层，node 侧会读到没有 ok 字段的裸 dict，按失败处理。
    try:
        if S.mode == "native":
            # 原生浏览器是用户的窗口：只断开连接，不 close context/browser
            if S.pw is not None:
                await S.pw.stop()
            S.pw = None
            if S.proc is not None:
                _kill_tree(S.proc.pid)
                S.proc = None
            S.browser = None
        else:
            try:
                if S.context is not None:
                    await S.context.close()
            except Exception:
                pass
            try:
                if S.browser is not None:
                    await S.browser.close()
            except Exception:
                pass
            try:
                if S.pw is not None:
                    await S.pw.stop()
            except Exception:
                pass
    except Exception:
        pass
    return _ok({"counts": counts, "mode": S.mode})


def _run(coro: Any, timeout: float) -> dict[str, Any]:
    assert S.loop is not None
    fut = asyncio.run_coroutine_threadsafe(coro, S.loop)
    try:
        return fut.result(timeout=timeout)
    except Exception as exc:
        try:
            fut.cancel()
        except Exception:
            pass
        return _err("TIMEOUT" if isinstance(exc, TimeoutError) else "[exception]", f"{type(exc).__name__}: {exc}")


# ─────────────────────────────────────────────────────────────
# 方法
# ─────────────────────────────────────────────────────────────


def health(args: dict[str, Any]) -> dict[str, Any]:
    try:
        import importlib.util

        has_playwright = importlib.util.find_spec("playwright") is not None
    except Exception:
        has_playwright = False
    return _ok(
        {
            "version": __version__,
            "python": sys.version.split()[0],
            "playwright": has_playwright,
            "nativeBrowser": find_native_browser() or "",
            "profileDir": _DEFAULT_PROFILE,
            "cwd": args.get("cwd", ""),
            "sessionId": S.session_id,
        }
    )


def record_start(args: dict[str, Any]) -> dict[str, Any]:
    if S.browser is not None:
        return _err("BUSY", f"已有活跃录制会话 {S.session_id}")
    S.session_id = str(args.get("sessionId") or uuid.uuid4())
    return _run(_start_async(args), timeout=float(args.get("timeoutSec") or 90))


def record_stop(_args: dict[str, Any]) -> dict[str, Any]:
    if S.browser is None:
        return _err("NO_SESSION", "当前没有活跃录制会话")
    return _run(_stop_async(), timeout=60)


def shutdown(_args: dict[str, Any]) -> dict[str, Any]:
    return _ok({"bye": True})


METHODS: dict[str, Callable[[dict[str, Any]], dict[str, Any]]] = {
    "health": health,
    "record_start": record_start,
    "record_stop": record_stop,
}


def _loop_thread() -> None:
    loop = asyncio.new_event_loop()
    S.loop = loop
    asyncio.set_event_loop(loop)
    loop.run_forever()


def main() -> int:
    S.thread = threading.Thread(target=_loop_thread, name="forge-recorder-loop", daemon=True)
    S.thread.start()
    # 等 loop 起来（最多 1s）
    for _ in range(100):
        if S.loop is not None:
            break
        time.sleep(0.01)

    stop = False
    while not stop:
        line = sys.stdin.readline()
        if not line:
            break
        line = line.strip()
        if not line:
            continue
        try:
            env = json.loads(line)
        except json.JSONDecodeError as exc:
            S.write_line({"type": "server-response", "rpcId": "", "result": _err("[json]", f"bad request: {exc}")})
            continue

        rpc_id = env.get("rpcId", "")
        method = env.get("method", "")
        args = (env.get("payload") or {}).get("args") or {}

        if method == "shutdown":
            S.write_line({"type": "server-response", "rpcId": rpc_id, "result": shutdown(args)})
            break

        handler = METHODS.get(method)
        if handler is None:
            result = _err("[method]", f"unknown method: {method}")
        else:
            try:
                result = handler(args)
            except Exception as exc:
                result = _err("[exception]", f"{type(exc).__name__}: {exc}")

        S.write_line({"type": "server-response", "rpcId": rpc_id, "result": result})
        if method == "record_stop" and result.get("ok"):
            stop = True

    try:
        if S.loop is not None:
            S.loop.call_soon_threadsafe(S.loop.stop)
    except Exception:
        pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
