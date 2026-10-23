"""真实浏览器（Chrome / Edge）的查找、启动与 CDP 附加。

设计目标（对应整体方案）：
- 启动「原生浏览器」：真实 Chrome/Edge、带登录 cookie、风控友好；
- 窗口可被其他窗口覆盖、不最小化，被覆盖时仍持续渲染（防休眠 / 防后台黑屏参数）；
- 通过 CDP 远程调试端口对外提供截图与页面控制能力（配合 capture.py 使用）。

核心原则：截图一律走浏览器渲染层（CDP / Playwright），
不使用屏幕抓图（ImageGrab / mss / pyautogui）——窗口被盖住时屏幕抓图拿到的是遮挡画面，
而 CDP 截图取自渲染管线，不受遮挡影响。

用法示例::

    from helper.browser import ensure_browser

    handle = ensure_browser()                # 已有 9222 端口 CDP 则附加，否则自动启动
    handle.close()                           # 仅关闭由本模块启动的实例（附加模式不生效）
"""
from __future__ import annotations

import dataclasses
import os
import subprocess
import time
import urllib.request
from pathlib import Path
from typing import Sequence

DEFAULT_CDP_PORT = 9222
CDP_HOST = "127.0.0.1"

# 常见安装路径（按优先级探测；可用参数 executable 或环境变量 HOT_BROWSER_EXE 覆盖）
_CHROME_CANDIDATES: tuple[str, ...] = (
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
)
_EDGE_CANDIDATES: tuple[str, ...] = (
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
)

# 防休眠 / 防后台黑屏启动参数。
# 关键项：--disable-backgrounding-occluded-windows 与
# --disable-features=CalculateNativeWinOcclusion —— 二者配合让窗口被遮挡时依然持续绘制，
# 否则被盖住的标签页会暂停渲染，CDP 截出来是黑屏或旧帧。
ANTI_SLEEP_FLAGS: tuple[str, ...] = (
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
    "--disable-background-networking",
    "--disable-hang-monitor",
    "--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling",
    "--autoplay-policy=no-user-gesture-required",
)


def default_profile_dir(port: int) -> Path:
    """独立浏览器配置目录（登录 cookie 持久化在这里，不动用户日常浏览器）。"""
    base = Path(os.getenv("HOT_BROWSER_PROFILE_DIR") or (Path.home() / ".hot-prompt_browser_profiles"))
    return base / f"profile-{port}"


def find_browser(executable: str | os.PathLike | None = None, prefer: str = "chrome") -> Path:
    """定位 Chrome / Edge 可执行文件。

    Args:
        executable: 显式指定浏览器可执行文件路径（也可通过环境变量 HOT_BROWSER_EXE 指定）。
        prefer: 未显式指定时的偏好，"chrome" 或 "edge"。

    Returns:
        浏览器可执行文件路径。

    Raises:
        FileNotFoundError: 未找到可用的浏览器。
    """
    for raw in (executable, os.getenv("HOT_BROWSER_EXE")):
        if raw:
            path = Path(os.path.expandvars(os.path.expanduser(str(raw))))
            if path.is_file():
                return path
            raise FileNotFoundError(f"指定的浏览器可执行文件不存在: {path}")

    if prefer not in ("chrome", "edge"):
        prefer = "chrome"
    groups = (
        (_CHROME_CANDIDATES, _EDGE_CANDIDATES) if prefer == "chrome" else (_EDGE_CANDIDATES, _CHROME_CANDIDATES)
    )
    for group in groups:
        for raw in group:
            path = Path(os.path.expandvars(os.path.expanduser(raw)))
            if path.is_file():
                return path

    raise FileNotFoundError(
        "未找到 Chrome / Edge。请通过参数 executable 或环境变量 HOT_BROWSER_EXE 指定浏览器路径。"
    )


def cdp_alive(port: int = DEFAULT_CDP_PORT, host: str = CDP_HOST, timeout: float = 2.0) -> bool:
    """探测指定端口上是否有可用的 CDP 服务。"""
    url = f"http://{host}:{port}/json/version"
    try:
        with urllib.request.urlopen(url, timeout=timeout) as resp:
            return resp.status == 200
    except Exception:
        return False


def wait_for_cdp(port: int = DEFAULT_CDP_PORT, host: str = CDP_HOST, timeout: float = 45.0) -> bool:
    """轮询等待浏览器开启 CDP 端口。"""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if cdp_alive(port, host):
            return True
        time.sleep(0.5)
    return False


def build_launch_command(
    executable: str | os.PathLike | None = None,
    port: int = DEFAULT_CDP_PORT,
    user_data_dir: str | os.PathLike | None = None,
    window_size: str | None = None,
    prefer: str = "chrome",
) -> str:
    """生成「手动启动」浏览器用的完整命令行（可直接复制到 cmd/PowerShell 执行）。"""
    exe = find_browser(executable, prefer=prefer)
    profile = Path(user_data_dir) if user_data_dir else default_profile_dir(port)
    parts = [f'"{exe}"', f"--remote-debugging-port={port}", f'--user-data-dir="{profile}"',
             "--no-first-run", "--no-default-browser-check"]
    parts.extend(ANTI_SLEEP_FLAGS)
    if window_size:
        parts.append(f"--window-size={window_size}")
    return " ".join(parts)


@dataclasses.dataclass
class BrowserHandle:
    """已启动 / 已附加的浏览器句柄。

    - attached=True：附加到已有实例（手动启动场景），close() 不生效，不负责关闭它；
    - attached=False：由本模块启动，close() 会结束整个浏览器进程树。
    """

    endpoint: str
    attached: bool = False
    process: subprocess.Popen | None = None
    executable: Path | None = None
    user_data_dir: Path | None = None
    port: int = DEFAULT_CDP_PORT

    @property
    def cdp_url(self) -> str:
        return self.endpoint

    def close(self, wait: float = 3.0) -> None:
        """关闭由本模块启动的浏览器（附加模式为 no-op）。"""
        if self.attached or self.process is None:
            return
        proc = self.process
        try:
            proc.terminate()
        except Exception:
            pass
        try:
            proc.wait(timeout=wait)
        except subprocess.TimeoutExpired:
            pass
        if proc.poll() is None:
            _kill_process_tree(proc.pid)


def _kill_process_tree(pid: int) -> None:
    if os.name == "nt":
        subprocess.run(
            ["taskkill", "/PID", str(pid), "/T", "/F"],
            capture_output=True,
            check=False,
        )
    else:
        try:
            os.killpg(os.getpgid(pid), 9)
        except Exception:
            pass


def launch_browser(
    executable: str | os.PathLike | None = None,
    port: int = DEFAULT_CDP_PORT,
    user_data_dir: str | os.PathLike | None = None,
    window_size: str | None = None,
    extra_flags: Sequence[str] = (),
    prefer: str = "chrome",
) -> BrowserHandle:
    """启动原生 Chrome / Edge（可见窗口、不最小化），开启 CDP 远程调试端口。

    使用独立 user-data-dir（默认 ``~/.hot-prompt_browser_profiles/profile-<port>``），
    首次启动后在该窗口内完成登录，cookie 会持久化到该目录，之后复用登录态。

    Args:
        executable: 浏览器可执行文件路径（默认自动探测）。
        port: CDP 调试端口。
        user_data_dir: 独立配置目录（持久化登录 cookie）。
        window_size: 窗口尺寸，如 "1280,800"。
        extra_flags: 附加启动参数。
        prefer: 未指定 executable 时优先 chrome 还是 edge。

    Returns:
        BrowserHandle；截图完成后调用 handle.close() 关闭（仅对自启实例生效）。

    Raises:
        RuntimeError: 浏览器未能在超时时间内开启 CDP 端口（常见原因：
            同名 user-data-dir 已被一个不带调试端口的实例占用）。
    """
    exe = find_browser(executable, prefer=prefer)
    profile = Path(user_data_dir) if user_data_dir else default_profile_dir(port)
    profile.mkdir(parents=True, exist_ok=True)

    flags = [
        f"--remote-debugging-port={port}",
        f"--user-data-dir={profile}",
        "--no-first-run",
        "--no-default-browser-check",
        *ANTI_SLEEP_FLAGS,
        *extra_flags,
    ]
    if window_size:
        flags.append(f"--window-size={window_size}")

    creationflags = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
    # 重定向子进程 stdio：浏览器是 GUI 进程，无需占用调用方的控制台句柄，
    # 否则会拖住父进程的输出管道（表现为脚本 stdout 丢失 / 等待异常）。
    devnull = subprocess.DEVNULL
    proc = subprocess.Popen(
        [str(exe), *flags],
        creationflags=creationflags,
        stdin=devnull,
        stdout=devnull,
        stderr=devnull,
    )

    if not wait_for_cdp(port, timeout=45.0):
        try:
            proc.terminate()
        except Exception:
            pass
        raise RuntimeError(
            f"浏览器在 {port} 端口开启 CDP 超时。常见原因：同一个 user-data-dir（{profile}）"
            "已被一个未带 --remote-debugging-port 的实例占用。请先关闭该实例，或换一个 user_data_dir。"
        )
    return BrowserHandle(
        endpoint=f"http://{CDP_HOST}:{port}",
        attached=False,
        process=proc,
        executable=exe,
        user_data_dir=profile,
        port=port,
    )


def ensure_browser(
    executable: str | os.PathLike | None = None,
    port: int = DEFAULT_CDP_PORT,
    user_data_dir: str | os.PathLike | None = None,
    window_size: str | None = None,
    extra_flags: Sequence[str] = (),
    prefer: str = "chrome",
    launch_if_missing: bool = True,
) -> BrowserHandle:
    """附加到已有浏览器；若端口上没有 CDP 服务则自动启动一个。

    手动启动场景：用户已自行打开带 ``--remote-debugging-port=<port>`` 的浏览器，
    本函数直接附加（attached=True），不会重复启动、也不会在 close() 时误关。
    """
    if cdp_alive(port):
        return BrowserHandle(endpoint=f"http://{CDP_HOST}:{port}", attached=True)
    if not launch_if_missing:
        raise RuntimeError(
            f"端口 {port} 上没有正在运行的 CDP 浏览器。请先手动启动（参考 build_launch_command），"
            "或调用 ensure_browser(launch_if_missing=True)。"
        )
    return launch_browser(
        executable=executable,
        port=port,
        user_data_dir=user_data_dir,
        window_size=window_size,
        extra_flags=extra_flags,
        prefer=prefer,
    )
