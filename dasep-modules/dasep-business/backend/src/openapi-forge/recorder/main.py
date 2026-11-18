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
import re
import sys
import threading
import time
import urllib.parse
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
        self.counts = {
            "exchanges": 0,
            "pages": 0,
            "bypassed": 0,
            "errors": 0,
            # 自动遍历：visited = 真正打开过的页面，skipped = 因安全策略跳过（登录页/登出页/文件下载）
            "crawlPages": 0,
            "crawlSkipped": 0,
            "crawlErrors": 0,
            # DOM 元信息采集：用于给字段补中文标签
            "pageMeta": 0,
            # 弹窗抽取脚本自身的报错次数（>0 说明是脚本失败，不是"用户没开弹窗"）
            "metaErrors": 0,
        }
        self.page_seen: set[str] = set()
        # DOM 元信息按归一化 URL 去重（同一页被反复打开只取一次）
        self.meta_seen: set[str] = set()
        # 弹窗抽取脚本的报错计数（见 counts["metaErrors"]）
        self.meta_errors = 0
        self.crawl_running = False
        # 是否保留登录态（决定 note 里怎么写 profile 的去留）
        self.keep_profile = False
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


# ─────────────────────────────────────────────────────────────
# DOM 元信息采集 + 自动遍历
# ─────────────────────────────────────────────────────────────
#
# 为什么抓 DOM：抓包只能给出「字段叫什么、什么类型」，给不出「这个字段是干嘛的」。
# 而页面上这些信息是现成的 —— 表头 `th`、表单 `label`、`placeholder`、按钮文字。
# 把它们和请求参数名对齐，契约里的字段就能带上中文标签，且**有据可查**（不是模型编的）。
#
# 为什么默认不点页面内的按钮：UI 上一个「删除」就真会删数据，录制只应旁观。
# 需要点「查询 / 搜索」这类只读按钮时，通过白名单显式开启，且黑名单永远生效。

# 永远不允许点击的文字（哪怕调用方把它写进白名单）
DANGEROUS_ACTION_RE = re.compile(
    r"(删除|清空|清除|停用|启用|禁用|保存|提交|重置密码|修改密码|导入|注销|退出|sign\s*out|delete|clear|submit|save|remove)",
    re.IGNORECASE,
)
# 登录 / 登出页不遍历（登录页没有业务接口，登出链接点一下会话就没了）
LOGIN_LIKE_RE = re.compile(r"(login|signin|sign-in|logout|signout|sign-out|注销|退出登录)", re.IGNORECASE)
# 文件下载链接不遍历（会变成下载而不是页面）
FILE_LIKE_RE = re.compile(r"\.(pdf|xls|xlsx|doc|docx|ppt|pptx|zip|rar|7z|png|jpe?g|gif|mp4|mp3|csv)(\?|$)", re.IGNORECASE)

# 侧栏 / 导航条目识别：**不认 class 名**（各系统写法千差万别），三层递进：
#   ① 调用方给的 CSS 选择器（最准）
#   ② 语义标签：nav / aside / [role=navigation|menu|menubar]
#   ③ 结构特征：短文字、可见、同层 ≥3 个、竖排（贴左）或横排（贴顶）—— 菜单的形状
# 找到的条目打上临时属性 data-of-nav，后续按属性精确点击（文字匹配会被图标/空白/同名干扰）。
NAV_ITEMS_JS = r"""(selector) => {
  document.querySelectorAll('[data-of-nav]').forEach((el) => el.removeAttribute('data-of-nav'));

  const vis = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const s = getComputedStyle(el);
    return s.display !== 'none' && s.visibility !== 'hidden' && s.pointerEvents !== 'none';
  };
  const labelOf = (el) => {
    const raw = (el.innerText || el.textContent || '').trim();
    if (!raw || raw.includes('\n')) return '';
    const t = raw.replace(/\s+/g, ' ');
    if (t.length < 2 || t.length > 12) return '';
    return t;
  };
  const W = window.innerWidth, H = window.innerHeight;

  // 在若干「容器」里收集可点条目；没有容器就扫自己的直接子节点
  const harvest = (root, own) => {
    const kids = own ? Array.from(root.children) : Array.from(
      root.querySelectorAll('li, a, button, [role="menuitem"], [role="link"], [role="tab"], [tabindex="0"]')
    );
    const out = [];
    for (const el of kids) {
      if (!vis(el)) continue;
      const t = labelOf(el);
      if (!t) continue;
      out.push({ el: el, text: t });
    }
    return out;
  };

  const candidates = [];
  let usedSelector = false;

  // ① 显式选择器：用户/模型指定，优先级最高
  if (selector) {
    try {
      const roots = Array.from(document.querySelectorAll(selector));
      for (const r of roots) candidates.push(...harvest(r, false));
      usedSelector = candidates.length > 0;
    } catch (e) { /* 选择器非法就当没传 */ }
  }

  // ② 语义标签
  if (!usedSelector) {
    const roots = Array.from(document.querySelectorAll('nav, aside, [role="navigation"], [role="menu"], [role="menubar"]'));
    for (const r of roots) candidates.push(...harvest(r, true));
  }

  // ③ 结构特征：同层短文字条目「成列/成行」即为菜单
  const addStructural = () => {
    const els = Array.from(document.querySelectorAll('body *'));
    for (const parent of els) {
      if (!vis(parent)) continue;
      const rect = parent.getBoundingClientRect();
      const kids = Array.from(parent.children).filter(vis);
      if (kids.length < 3 || kids.length > 60) continue;
      const items = [];
      for (const k of kids) {
        const t = labelOf(k);
        const r = k.getBoundingClientRect();
        if (!t) { items.length = 0; break; }
        items.push({ el: k, text: t, x: r.left, y: r.top, w: r.width, h: r.height });
      }
      if (items.length < 3) continue;
      // 竖排：每行一个，y 递增且间距小，整体贴左
      const vertical = items.every((it, i) =>
        i === 0 || (it.y >= items[i - 1].y && it.y - items[i - 1].y < 60 && Math.abs(it.x - items[0].x) < 24));
      const leftSide = rect.left < W * 0.35 && rect.width <= W * 0.45;
      // 横排：同一行，x 递增
      const horizontal = items.every((it, i) => i === 0 || (Math.abs(it.y - items[0].y) < 18 && it.x > items[i - 1].x));
      const topBar = rect.top < H * 0.22;
      if ((vertical && leftSide) || (horizontal && topBar)) candidates.push(...items.map((it) => ({ el: it.el, text: it.text })));
    }
  };
  if (candidates.length === 0) addStructural();

  const seen = new Set();
  const out = [];
  let i = 0;
  // 菜单路径：向上找几层「短文字、孩子不多」的祖先，拼出 基础数据 / 工厂建模 这种层级
  const trailOf = (el) => {
    const out = [];
    let p = el.parentElement;
    for (let n = 0; n < 5 && p; n += 1, p = p.parentElement) {
      const kids = p.children ? p.children.length : 0;
      if (kids === 0 || kids > 8) continue;
      const t = labelOf(p);
      if (t) out.unshift(t);
      if (out.length >= 3) break;
    }
    return out;
  };
  for (const c of candidates) {
    if (seen.has(c.text)) continue;
    seen.add(c.text);
    c.el.setAttribute('data-of-nav', String(i));
    const anchor = c.el.closest ? c.el.closest('a') : null;
    out.push({ i: i, text: c.text, href: (anchor && anchor.href) || '', trail: trailOf(c.el) });
    i += 1;
    if (i >= 120) break;
  }
  return out;
}"""

# 页面信息抽取：标题、面包屑、表头、表单字段、按钮文字。
# 只用可访问性/语义标签，不猜 class 名（各家 UI 框架 class 各异，猜了就会漏）。
DOM_META_JS = """
() => {
  const txt = (el) => ((el && (el.innerText || el.textContent)) || '').replace(/\\s+/g, ' ').trim();
  const uniq = (arr) => Array.from(new Set((arr || []).filter(Boolean)));
  const cleanupLabel = (s) => (s || '').replace(/[：:＊*\\s]/g, '').trim();
  const breadcrumb = uniq(Array.from(document.querySelectorAll(
    '.el-breadcrumb__item, .el-breadcrumb__inner, [aria-label="breadcrumb"] li, .ant-breadcrumb li'
  )).map(txt)).filter(t => t && t.length <= 24).slice(0, 6);
  // 表头带上列 key（组件库常把列 key 写在 data-col / data-key / data-field 上）：
  // 这是把「账号」对回 `userid` 的唯一可靠线索，比猜列顺序强得多
  const columns = Array.from(document.querySelectorAll(
    'table thead th, .el-table__header-wrapper th, .el-table__header th, .ant-table-thead th'
  )).map((el) => ({
    key: el.getAttribute('data-col') || el.getAttribute('data-key') || el.getAttribute('data-field') || '',
    label: txt(el),
  })).filter((c) => c.label && c.label.length <= 30).slice(0, 60);
  const fields = [];
  /**
   * 弹窗根：先认 ARIA 语义（role=dialog / aria-modal=true），再退到组件库常见容器类名。
   * 有弹窗时**字段只从弹窗里取** —— 底下列表页的搜索框不该混进编辑表单，
   * 否则「必填」会挂到筛选框上，字段顺序也全乱。
   */
  const dialogRoot = (() => {
    /**
     * 可见性判定**不能用 `offsetParent`**：`position: fixed` 的元素（弹层、Modal、drawer）
     * 的 offsetParent 恒为 null，于是「固定定位的弹窗」会被判成不可见 —— 2026-11-18 实测
     * 由此导致弹窗证据一条都没落（页面上明明点了新增/修改/删除，`form: true` 仍是 0）。
     */
    const visible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return false;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
      return true;
    };
    const byAria = Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"]'))
      .filter((el) => visible(el) && txt(el));
    if (byAria.length > 0) return byAria[byAria.length - 1];
    const byClass = Array.from(document.querySelectorAll('[class*="dialog"], [class*="modal"]'))
      .filter((el) => visible(el) && el.querySelector('input, textarea, select, [role="combobox"]'));
    if (byClass.length > 0) return byClass[byClass.length - 1];
    /**
     * 第三档兜底：没有 aria、类名也不带 dialog/modal 的自研弹层。
     * 只认「浮层 + 面积够大 + 至少 2 个控件 + 至少 1 个 label」，避免把列表页的搜索栏
     * 当成表单（那会给出错误的必填证据）。
     */
    const overlays = Array.from(document.querySelectorAll('div, section, aside, form')).filter((el) => {
      if (!visible(el)) return false;
      const cs = getComputedStyle(el);
      if (cs.position !== 'fixed' && cs.position !== 'absolute') return false;
      const r = el.getBoundingClientRect();
      if (r.width * r.height < innerWidth * innerHeight * 0.08) return false;
      if (el.querySelectorAll('input, textarea, select, [role="combobox"]').length < 2) return false;
      return el.querySelectorAll('label').length >= 1;
    });
    return overlays.length > 0 ? overlays[overlays.length - 1] : null;
  })();
  const scope = dialogRoot || document;
  for (const lab of Array.from(scope.querySelectorAll('label'))) {
    const forId = lab.getAttribute('for') || '';
    const label = cleanupLabel(txt(lab));
    if (!label || label.length > 24) continue;
    if (forId) fields.push({ name: forId, label, source: 'label-for' });
    // 无 for（常见于组件库）：取同一容器内最近的输入框
    else {
      const box = lab.closest('.form-item, .el-form-item, .ant-form-item') || lab.parentElement;
      const input = box ? box.querySelector('input, textarea, select') : null;
      if (input) {
        const name = input.getAttribute('name') || input.getAttribute('id') || '';
        if (name) fields.push({ name, label, source: 'label-sibling' });
      }
    }
  }
  for (const el of Array.from(scope.querySelectorAll('input, textarea, select'))) {
    const name = el.getAttribute('name') || el.getAttribute('id') || '';
    const label = cleanupLabel(el.getAttribute('aria-label') || el.getAttribute('placeholder') || '');
    if (name && label) fields.push({ name, label, source: 'placeholder' });
  }
  // 必填证据：DOM 上的 required / aria-required，或 label 文本里的 *（★ 只取证据，不猜）
  const requiredOf = (el) => {
    if (!el) return false;
    if (el.required === true) return true;
    const aria = (el.getAttribute('aria-required') || '').toLowerCase();
    if (aria === 'true') return true;
    const box = el.closest && (el.closest('.form-item, .el-form-item, .ant-form-item') || el.parentElement);
    const lab = box ? box.querySelector('label') : null;
    return !!(lab && /[*＊]/.test((lab.innerText || lab.textContent) || ''));
  };
  for (const f of fields) f.required = false;
  for (const el of Array.from(scope.querySelectorAll('input, textarea, select'))) {
    const name = el.getAttribute('name') || el.getAttribute('id') || '';
    if (!name) continue;
    const req = requiredOf(el);
    if (!req) continue;
    const hit = fields.find((f) => f.name === name);
    if (hit) hit.required = true;
    else fields.push({ name, label: cleanupLabel(el.getAttribute('aria-label') || ''), source: 'required', required: true });
  }

  // ── 结构兜底：控件没有 name / id 时，靠「容器里的 label 文本」认字段 ────────────
  // 实测（永逊MES）：102 个输入框 0 个 name、0 个 id，上面两条规则一条都对不上，
  // 于是弹窗里一个字段都记不到，必填也就永远没有 dom 证据。这里不猜字段名：
  // name 如实留空，label 记原文，另外标 control（input / select / textarea / combobox），
  // 必填取「label 文本里有 *」或 required / aria-required —— 只记 DOM 上有的事实。
  const labelBoxOf = (el) => {
    let node = el.parentElement;
    for (let i = 0; node && i < 3; i += 1) {
      const lab = node.querySelector('label');
      if (lab && txt(lab)) return { box: node, label: txt(lab) };
      node = node.parentElement;
    }
    return null;
  };
  const allControls = Array.from(scope.querySelectorAll('input, textarea, select, [role="combobox"]'));
  for (const el of allControls) {
    const type = el.getAttribute('type') || '';
    if (type === 'hidden' || type === 'password') continue;
    const name = el.getAttribute('name') || el.getAttribute('id') || el.getAttribute('data-field') || '';
    if (name) continue; // 有名有姓的上面已经收了，这里只补"没有 name/id"的
    const found = labelBoxOf(el);
    const rawLabel = found ? found.label : '';
    const label = cleanupLabel(rawLabel);
    if (!label || label.length > 24) continue;
    const control = el.getAttribute('role') === 'combobox' ? 'combobox' : (el.tagName || '').toLowerCase();
    const required = requiredOf(el) || /[*＊]/.test(rawLabel);
    const entry = { name: '', label, source: 'form-item', control, required: !!required };
    if (!fields.some((f) => f.name === '' && f.label === label && (f.control || '') === control)) fields.push(entry);
  }

  const buttons = uniq(Array.from(document.querySelectorAll('button, [role="button"], .el-button, a.el-button'))
    .map(txt)).filter(t => t && t.length <= 16).slice(0, 40);
  // 下拉的选项：`text` 是给人看的名字（如公司名），`value` 是主键 ——
  // 有它才能把「company_id 那个裸 id」还原成「选公司」，没有就只能是普通输入框。
  const selects = Array.from(scope.querySelectorAll('select')).slice(0, 30).map((el) => ({
    name: el.getAttribute('name') || el.getAttribute('id') || '',
    options: Array.from(el.options || []).slice(0, 200).map((o) => ({ value: o.value, text: txt(o) })),
  })).filter((s) => s.name && s.options.length > 0);

  // 自定义下拉（Element / Ant / 自研组件）：页面上没有 <select>，选项只在**弹层打开时**存在。
  // 只认可访问性语义（role=listbox / role=option），不认任何 class 名 —— 换一家 UI 库也照样能认。
  const labelOf = (el) => {
    if (!el) return '';
    const by = el.getAttribute('aria-labelledby') || '';
    if (by) {
      const joined = by.split(/\\s+/)
        .map((id) => { const n = id ? document.getElementById(id) : null; return n ? txt(n) : ''; })
        .filter(Boolean).join(' ');
      if (joined) return cleanupLabel(joined);
    }
    return cleanupLabel(el.getAttribute('aria-label') || el.getAttribute('placeholder') || '');
  };
  const active = document.activeElement;
  const listboxes = [];
  // 弹层终端在 body 上（Element / Ant 的 popper 都会 teleport 出去），所以这里仍扫整页
  for (const lb of Array.from(document.querySelectorAll('[role="listbox"]')).slice(0, 20)) {
    const options = Array.from(lb.querySelectorAll('[role="option"], li')).slice(0, 200)
      .map((el) => txt(el)).filter((t) => t && t.length <= 40);
    if (options.length < 2) continue;
    // 触发者：先按 aria-controls 反查，再退到当前焦点（刚点开的那个），最后退到页面上唯一的 combobox
    const lbId = lb.getAttribute('id') || '';
    let trigger = null;
    if (lbId) {
      for (const el of Array.from(document.querySelectorAll('[role="combobox"], [aria-haspopup="listbox"]'))) {
        if ((el.getAttribute('aria-controls') || '').split(/\\s+/).includes(lbId)) { trigger = el; break; }
      }
    }
    if (!trigger && active && (active.getAttribute('role') === 'combobox' || active.getAttribute('aria-haspopup') === 'listbox' || active.tagName === 'INPUT')) trigger = active;
    if (!trigger) trigger = document.querySelector('[role="combobox"], [aria-haspopup="listbox"]');
    listboxes.push({
      trigger: labelOf(trigger),
      name: (trigger && (trigger.getAttribute('name') || trigger.getAttribute('id') || '')) || '',
      options,
    });
  }
  const heading = txt(document.querySelector('h1, .page-title, .el-page-header__content, .title'));
  // 输入框原始属性：字段对不上时靠它判断"是页面没渲染完，还是页面本来就没写 name"
  const inputs = Array.from(scope.querySelectorAll('input, textarea, select')).slice(0, 20).map((el) => ({
    name: el.getAttribute('name') || '', id: el.getAttribute('id') || '',
    type: el.getAttribute('type') || el.tagName.toLowerCase(),
    placeholder: el.getAttribute('placeholder') || '', ariaLabel: el.getAttribute('aria-label') || '',
  }));
  return {
    title: heading || document.title || '',
    documentTitle: document.title || '',
    breadcrumb,
    columns,
    fields: fields.slice(0, 160),
    /** 无名控件补出来的字段数：`_watch_dialog_meta` 靠它判断"弹窗确实开了"，不再要求有 name。 */
    formCount: fields.filter((f) => f.control).length,
    /** 本次是否处在弹窗里（有弹窗时字段只来自弹窗子树）。 */
    dialog: dialogRoot !== null,
    buttons,
    selects,
    listboxes,
    inputs,
  };
}
"""


def _mask_secret(value: str) -> str:
    """账号只回掩码（a***n），绝不回原文。"""
    s = str(value or "")
    if len(s) <= 2:
        return "*" * len(s)
    return s[0] + "*" * (len(s) - 2) + s[-1]


def _norm_url(url: str) -> str:
    """归一化：去 hash、去末尾斜杠。用于遍历去重。"""
    if not url:
        return ""
    try:
        parts = urllib.parse.urlsplit(url)
    except Exception:
        return url
    path = parts.path.rstrip("/")
    query = f"?{parts.query}" if parts.query else ""
    return f"{parts.scheme}://{parts.netloc}{path}{query}".lower()


def _origin(url: str) -> str:
    try:
        parts = urllib.parse.urlsplit(url)
    except Exception:
        return ""
    return f"{parts.scheme}://{parts.netloc}".lower()


async def _harvest(page: Any, attempts: int = 3) -> None:
    """抓当前页的 DOM 元信息 → page-meta.ndjson（按归一化 URL 去重）。

    ★ 只抓一次经常抓到空壳：SPA（Next/React）在 `domcontentloaded` 之后才挂表单，
      要等框架渲染完才有 label / placeholder。所以空结果会重试，而不是把空结果当成"这页没有字段"。
    """
    try:
        url = page.url
    except Exception:
        return
    key = _norm_url(url)
    # 只收 http(s) 业务页：复用系统浏览器时首页是 chrome://new-tab-page 之类的浏览器页，
    # 抓它只会得到一行垃圾（而且此时 evaluate 还会落到后面才加载的业务页上，内容张冠李戴）
    if not key.startswith("http") or key in S.meta_seen:
        return

    meta: Any = None
    # 先占位再去重：导航监听和首屏采集可能同时抓到同一页，否则会写出两条重复行
    S.meta_seen.add(key)
    for i in range(max(1, attempts)):
        try:
            meta = await page.evaluate(DOM_META_JS)
        except Exception:
            meta = None
        if isinstance(meta, dict) and (meta.get("fields") or meta.get("columns") or meta.get("buttons")):
            break
        if i < attempts - 1:
            await asyncio.sleep(1.2)
    if not isinstance(meta, dict):
        S.counts["errors"] += 1
        return

    # 同一字段名可能被 label 和 placeholder 各报一次：按 name 去重，优先 label
    seen: set[str] = set()
    fields: list[dict[str, Any]] = []
    for f in meta.get("fields") or []:
        name = str((f or {}).get("name") or "").strip()
        if not name or name.lower() in seen:
            continue
        seen.add(name.lower())
        entry: dict[str, Any] = {
            "name": name,
            "label": str(f.get("label") or ""),
            "source": str(f.get("source") or ""),
        }
        # 必填是 DOM 证据（required / aria-required / label 带 *），只留 true 的
        if (f or {}).get("required") is True:
            entry["required"] = True
        fields.append(entry)

    row = {
        "url": url,
        "ts": int(time.time() * 1000),
        "title": str(meta.get("title") or ""),
        "documentTitle": str(meta.get("documentTitle") or ""),
        "breadcrumb": meta.get("breadcrumb") or [],
        "columns": meta.get("columns") or [],
        "fields": fields,
        "buttons": meta.get("buttons") or [],
        # 下拉选项（name → [{value,text}]）：关联字段能否还原成「选公司」就看它
        "selects": meta.get("selects") or [],
        # 自定义下拉弹层（role=listbox）的可见选项：没有原生 select 的 UI 库走这里
        "listboxes": meta.get("listboxes") or [],
        "inputs": meta.get("inputs") or [],
    }
    S.append("page-meta.ndjson", row)
    S.counts["pageMeta"] += 1


async def _watch_dialog_meta(page: Any) -> None:
    """手动模式下监听弹窗表单。

    为什么需要它：`_harvest` 只在页面导航时抓一次 DOM，而「新增 / 修改 / 删除」
    的字段、必填、下拉选项都在**点开后的弹窗**里——弹窗不是新地址，导航钩子不会触发，
    所以过去 `page-meta` 的 `fields` 恒为空，必填和关联字段也就无从确认。

    这里改成轮询：同一次录制里弹窗内容一变（按字段名集合做指纹）就补抓一行，
    与已有行按「地址 + 指纹」去重。只读观察，不点击任何东西。
    """
    while not S.stop.is_set():
        try:
            await asyncio.sleep(1.2)
        except Exception:
            return
        try:
            meta = await page.evaluate(DOM_META_JS)
        except Exception as err:
            # 过去这里静默 continue，弹窗证据一条没落也无从判断是「没开弹窗」还是「抽取脚本报错」。
            # 现在留一条可查的痕迹（不中断录制、只记第一次）。
            S.meta_errors += 1
            if S.meta_errors == 1:
                try:
                    S.append(
                        "recorder-warnings.ndjson",
                        {
                            "ts": int(time.time() * 1000),
                            "where": "watch_dialog_meta",
                            "url": page.url,
                            "error": f"{type(err).__name__}: {err}"[:400],
                        },
                    )
                except Exception:
                    pass
            continue
        if not isinstance(meta, dict):
            continue
        fields = meta.get("fields") or []
        columns = meta.get("columns") or []
        selects = meta.get("selects") or []
        listboxes = meta.get("listboxes") or []
        in_dialog = meta.get("dialog") is True
        # 判「弹窗形态」不再要求有 name/id：MES 这类输入框既无 name 也无 id，
        # 字段只能靠「容器里的 label」认（fields 里 name 留空、label 记原文）。
        # 列表页的搜索框也会产生这种字段，所以只在**弹窗里**（或整页没有表头）才记。
        if len(fields) == 0 and len(selects) == 0 and len(listboxes) == 0:
            continue
        if not in_dialog and len(columns) > 0:
            continue
        if not in_dialog and not any((f or {}).get("control") for f in fields):
            continue
        url = page.url
        # 指纹用 name + label + control：无 name 的字段（MES 这类）只能靠 label 区分，
        # 否则同一页面上「编辑工厂」和「新增公司」会被判成同一份表单而漏掉一份。
        sig = (
            _norm_url(url)
            + "|f:" + "|".join(sorted(
                (str((f or {}).get("name") or "") + "@" + str((f or {}).get("label") or "") + "@" + str((f or {}).get("control") or ""))
                for f in fields
            ))
            + "|s:" + "|".join(sorted(str((s or {}).get("name") or "") for s in selects))
            + "|l:" + "|".join(sorted(str(len((lb or {}).get("options") or [])) + "@" + str((lb or {}).get("name") or (lb or {}).get("trigger") or "") for lb in listboxes))
        )
        if sig in S.meta_seen:
            continue
        S.meta_seen.add(sig)
        seen: set[str] = set()
        out_fields: list[dict[str, Any]] = []
        for f in fields:
            name = str((f or {}).get("name") or "").strip()
            label = str((f or {}).get("label") or "").strip()
            control = str((f or {}).get("control") or "").strip()
            # 有 name 的去重看 name；没有 name 的去重看 label+control（label 是唯一线索）
            key = name.lower() if name else ("label:" + label + ":" + control)
            if key == "label::" or key in seen:
                continue
            seen.add(key)
            entry: dict[str, Any] = {
                "name": name,
                "label": label,
                "source": str(f.get("source") or ""),
            }
            if control:
                entry["control"] = control
            if (f or {}).get("required") is True:
                entry["required"] = True
            out_fields.append(entry)
        S.append(
            "page-meta.ndjson",
            {
                "url": url,
                "ts": int(time.time() * 1000),
                "title": str(meta.get("title") or ""),
                "documentTitle": str(meta.get("documentTitle") or ""),
                "breadcrumb": meta.get("breadcrumb") or [],
                "columns": [],
                "fields": out_fields,
                "buttons": meta.get("buttons") or [],
                "selects": meta.get("selects") or [],
                "listboxes": meta.get("listboxes") or [],
                "inputs": meta.get("inputs") or [],
                "form": True,
            },
        )
        S.counts["pageMeta"] += 1


async def _auto_login(page: Any, login: dict[str, Any]) -> dict[str, Any]:
    """用「设置 · 业务系统」里的凭据填表并（默认）点登录。

    ★ 凭据只在内存里：不写语料、不进日志、返回值只给掩码用户名。
    ★ 不猜字段：先 autocomplete，再 name/id，再中文 placeholder；命中不了就如实报"没找到输入框"。
    """
    username = str(login.get("username") or "")
    password = str(login.get("password") or "")
    submit = bool(login.get("autoSubmit", True))
    out: dict[str, Any] = {
        "attempted": True,
        "ok": False,
        "source": str(login.get("source") or ""),
        "usernameMasked": _mask_secret(username),
    }
    if not username or not password:
        out["message"] = "凭据不完整：缺用户名或密码"
        return out

    user_selectors = [
        'input[autocomplete="username"]',
        'input[name*="user" i]',
        'input[id*="user" i]',
        'input[placeholder*="账号"]',
        'input[placeholder*="用户名"]',
        'input[placeholder*="user" i]',
    ]
    pwd_selectors = ['input[autocomplete="current-password"]', 'input[type="password"]']

    # SPA 的表单在 domcontentloaded 之后才挂：先等密码框出现，否则会两手空空地报"没找到"
    try:
        await page.wait_for_selector('input[type="password"], input[autocomplete="username"]', timeout=15_000)
    except Exception:
        # 等不到也继续走下面的定位逻辑，交回更具体的原因
        pass
    try:
        await page.wait_for_load_state("networkidle", timeout=3_000)
    except Exception:
        pass

    async def first_visible(selectors: list[str]) -> Any:
        for sel in selectors:
            try:
                loc = page.locator(sel).first
                if await loc.count() == 0:
                    continue
                if await loc.is_visible():
                    return loc
            except Exception:
                continue
        return None

    user_loc = await first_visible(user_selectors)
    pwd_loc = await first_visible(pwd_selectors)
    if user_loc is None or pwd_loc is None:
        out["message"] = "没找到登录输入框（页面可能不是登录页，或表单还没渲染完）"
        return out

    # fill 不产生 keydown：避免触发前端「输入即校验 / 输入即提交」那条链
    try:
        await user_loc.fill(username)
        await pwd_loc.fill(password)
    except Exception as exc:
        out["message"] = f"填充失败（{type(exc).__name__}）"
        return out
    S.counts["loginFilled"] = S.counts.get("loginFilled", 0) + 1

    if not submit:
        out["message"] = "已填充账号密码，按你的设置未自动点登录"
        return out

    submitted = False
    for sel in (
        'button:has-text("登录")',
        'button:has-text("登陆")',
        'button:has-text("Login")',
        '[role="button"]:has-text("登录")',
        'input[type="submit"]',
    ):
        try:
            loc = page.locator(sel).first
            if await loc.count() == 0 or not await loc.is_visible():
                continue
            text = ((await loc.inner_text()) or "").strip()
            if text and DANGEROUS_ACTION_RE.search(text) and "登录" not in text:
                continue
            await loc.click(timeout=5_000)
            submitted = True
            break
        except Exception:
            continue
    if not submitted:
        try:
            await pwd_loc.press("Enter")
            submitted = True
        except Exception:
            out["message"] = "已填充账号密码，但没找到登录按钮"
            return out

    # 判成功：离开登录页（或页面上不再有密码框）
    ok = False
    for _ in range(30):
        await asyncio.sleep(0.5)
        try:
            url = page.url or ""
            if not LOGIN_LIKE_RE.search(url):
                ok = True
                break
            if await page.locator('input[type="password"]').count() == 0:
                ok = True
                break
        except Exception:
            pass

    out["ok"] = ok
    out["submitted"] = submitted
    if ok:
        S.counts["loginOk"] = S.counts.get("loginOk", 0) + 1
        out["message"] = "自动登录成功"
        await _harvest(page)
    else:
        S.counts["loginFailed"] = S.counts.get("loginFailed", 0) + 1
        out["message"] = "仍停留在登录页：账号或密码不对，或需要验证码 / 二次验证，请人工处理"
    S.emit("login")
    return out


async def _crawl(page: Any, seeds: list[str], max_pages: int, wait_login_sec: float, actions: list[str], nav_selector: str = "") -> None:
    """同源遍历：链接 BFS + **侧边菜单点击**（SPA 没有 a[href] 时靠它），绝不点危险按钮。

    ★ 这个函数会接管同一个浏览器窗口 —— 用户还在手工登录时启动会打断他，
      所以由 `crawlWaitLoginSec` 先等一会儿，并且默认至少要等 10 秒。
    """
    S.crawl_running = True
    try:
        if wait_login_sec > 0:
            S.emit("crawl-waiting")
            await asyncio.sleep(wait_login_sec)

        origin = _origin(seeds[0]) if seeds else ""
        queue = [u for u in seeds if u.startswith("http")]
        seen = {_norm_url(u) for u in queue}
        visited = 0

        while queue and visited < max_pages:
            url = queue.pop(0)
            if not url or _origin(url) != origin or LOGIN_LIKE_RE.search(url) or FILE_LIKE_RE.search(url):
                S.counts["crawlSkipped"] += 1
                continue
            try:
                await page.goto(url, wait_until="domcontentloaded", timeout=30_000)
                try:
                    await page.wait_for_load_state("networkidle", timeout=4_000)
                except Exception:
                    pass  # 有的系统一直在轮询，networkidle 永远等不到
            except Exception:
                S.counts["crawlErrors"] += 1
                continue

            visited += 1
            S.counts["crawlPages"] = visited
            await _harvest(page)
            S.emit("crawl")

            # ★ 自动遍历**绝不点任何按钮**（用户 2026-11-17 定规则：自动就只翻页面，
            #   按钮一律不碰）。以前这里还会按 crawlActions 白名单点「只读按钮」，
            #   那条路径已移除 —— 想要按钮背后的接口（含修改/删除），只能手动录制：
            #   你点，录制器照单收。见 _attach#on_response（不按 method 过滤）。
            if actions:
                S.counts["crawlSkipped"] += 1

            try:
                links = await page.eval_on_selector_all("a[href]", "els => els.map(e => e.href)")
            except Exception:
                links = []
            for link in links:
                n = _norm_url(link)
                if not n or n in seen:
                    continue
                if _origin(link) != origin or LOGIN_LIKE_RE.search(link) or FILE_LIKE_RE.search(link):
                    continue
                seen.add(n)
                queue.append(link)

        # ── 第二阶段：点导航条目（SPA 没有 a[href] 时全靠这一段） ──
        if visited < max_pages:
            visited += await _crawl_menus(page, max_pages - visited, origin, nav_selector)
            S.counts["crawlPages"] = visited

        S.emit("crawl-done")
    except Exception:
        S.counts["crawlErrors"] += 1
    finally:
        S.crawl_running = False


async def _crawl_menus(page: Any, budget: int, origin: str, nav_selector: str = "") -> int:
    """按导航条目逐个点开，每点一次采一页。返回**新访问**的页数。

    ★ 条目识别不写死 class 名：按 `nav_selector` → 语义标签 → 结构特征（见 NAV_ITEMS_JS）。
    ★ 只点链接/菜单条目，不点任何按钮动作；命中黑名单或登录/退出文字一律跳过。
    ★ 每轮重新枚举一次 —— 点开父级后子菜单才会出现在 DOM 里（两级树必须迭代）。
    """
    if budget <= 0:
        return 0
    clicked: set[str] = set()
    visited = 0
    rounds = 0
    while visited < budget and rounds < 8:
        rounds += 1
        try:
            items = await page.evaluate(NAV_ITEMS_JS, nav_selector)
        except Exception:
            items = []
        fresh = [it for it in items if isinstance(it, dict) and (str(it.get("text") or "")) not in clicked]
        if not fresh:
            break
        stale = False
        for it in fresh:
            if visited >= budget:
                break
            text = it.get("text") or ""
            idx = it.get("i")
            if DANGEROUS_ACTION_RE.search(text) or LOGIN_LIKE_RE.search(text):
                clicked.add(text)
                S.counts["crawlSkipped"] += 1
                continue
            try:
                locator = page.locator(f'[data-of-nav="{idx}"]').first
                if await locator.count() == 0 or not await locator.is_visible():
                    # 上一跳把 DOM 重绘了，临时属性没了 → 本轮作废，重新枚举（**不能记成已点**）
                    stale = True
                    break
                await locator.click(timeout=5_000)
            except Exception:
                clicked.add(text)
                S.counts["crawlErrors"] += 1
                continue
            clicked.add(text)
            try:
                await page.wait_for_load_state("networkidle", timeout=3_000)
            except Exception:
                pass
            await asyncio.sleep(0.6)
            if origin and _origin(page.url or "") != origin:
                S.counts["crawlSkipped"] += 1
                continue
            visited += 1
            await _harvest(page, attempts=2)
            # 菜单名 → 落地页：这是「左树/视图标题用原始菜单名」的唯一证据源。
            # 存疑的不写：点了没跳走（还在同一 URL）也记，因为两级菜单点父级只展开子级，
            # 后面子级点击会给出真正的落地页；按 (text, url) 去重即可。
            try:
                S.append("menu.ndjson", {
                    "ts": int(time.time() * 1000),
                    "text": text,
                    "trail": it.get("trail") or [],
                    "href": it.get("href") or "",
                    "url": page.url or "",
                    "page": _norm_url(page.url or ""),
                })
                S.counts["menus"] = int(S.counts.get("menus", 0)) + 1
            except Exception:
                pass
            S.emit("crawl")
        if stale:
            continue
    return visited


def _attach(page: Any) -> None:
    """挂载单页的监听：请求响应 → exchanges.ndjson，导航 → pages.ndjson + page-meta.ndjson。"""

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
        # 只记 http(s) 业务页：浏览器的 new-tab / devtools 页不是"访问过的页面"，
        # 记进去会让覆盖报告的分母凭空变大
        if not url or not url.startswith("http"):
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
        # 顺带抓这一页的 DOM 元信息（表头/表单标签/按钮），给字段补中文名
        asyncio.create_task(_harvest(page))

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
        # 调用方说了 keepProfile 才保留登录态；否则临时 profile，停止即删
        S.keep_profile = bool(args.get("keepProfile"))
        S.port = _pick_port()
        S.proc = _launch_native(native, S.port, S.profile, bool(args.get("headless")))
        if not _wait_cdp(S.port, 45.0):
            _kill_tree(S.proc.pid)
            raise RuntimeError(
                f"浏览器未在 {S.port} 端口开启 CDP。常见原因：profile 目录 {S.profile} "
                "已被一个不带 --remote-debugging-port 的实例占用。请关闭该窗口后重试。"
            )
        S.browser = await S.pw.chromium.connect_over_cdp(f"http://127.0.0.1:{S.port}")
        note = (
            f"已复用系统浏览器（profile: {S.profile}；"
            + ("保留登录态，下次无需重登" if S.keep_profile else "临时 profile，record_stop 后删除")
            + "）"
        )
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

    # 首屏也抓一次 DOM（用户可能停在首页，遍历前先把首页信息拿到）
    try:
        await _harvest(page)
    except Exception:
        pass

    # ── 自动登录（可选）：凭据只来自调用方的 vault 读取结果，不在本进程落任何副本 ──
    login_result: dict[str, Any] = {}
    login_cfg = args.get("autoLogin")
    if isinstance(login_cfg, dict):
        try:
            login_result = await _auto_login(page, login_cfg)
        except Exception as exc:
            login_result = {
                "attempted": True,
                "ok": False,
                "source": str(login_cfg.get("source") or ""),
                "usernameMasked": _mask_secret(str(login_cfg.get("username") or "")),
                "message": f"自动登录异常（{type(exc).__name__}）",
            }

    # ── 自动遍历（可选）：只有显式 autoCrawl 才接管窗口 ──
    crawl_note = ""
    if args.get("autoCrawl"):
        extra = [str(u) for u in (args.get("extraUrls") or []) if str(u).startswith("http")]
        seeds = ([page.url] if page.url and page.url.startswith("http") else []) + extra
        if not seeds:
            crawl_note = "autoCrawl 已开启但没有任何可遍历的入口地址（targetUrl 非同源 http 地址）"
        else:
            actions = args.get("crawlActions") or []
            if not isinstance(actions, list):
                actions = []
            # 自动登录成功就不用再等用户；否则至少等 10 秒留登录时间
            if login_result.get("ok"):
                wait_login = 3.0
            else:
                wait_login = max(10.0, float(args.get("crawlWaitLoginSec") or 20))
            max_pages = max(1, int(args.get("crawlMaxPages") or 60))
            nav_selector = str(args.get("crawlNavSelector") or "").strip()
            crawl_note = (
                f"已启动自动遍历：入口 {len(seeds)} 个、上限 {max_pages} 页、"
                f"先等 {int(wait_login)}s；只翻页面和左侧菜单，**不点任何按钮**"
                + (f"，导航选择器 {nav_selector}" if nav_selector else "，导航按结构自动识别")
                + "。新增/修改/删除 这类按钮背后的接口要用户自己点一次才会被采集。"
            )
            asyncio.create_task(_crawl(page, seeds, max_pages, wait_login, actions, nav_selector))

    # 弹窗表单的 DOM 证据（字段名 / 必填 / 下拉选项）：手动和自动都开着，只读不点击
    asyncio.create_task(_watch_dialog_meta(page))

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
            "crawl": crawl_note,
            **({"login": login_result} if login_result else {}),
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
