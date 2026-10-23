"""小红书平台适配器（xiaohongshu）。

小红书特有的逻辑收在这里，照 douyin.py 模板扩展：
- 页面准备：视口放大（默认 1920×1080）+ 关闭登录弹窗；
- 结构化元数据：从页面内嵌 __INITIAL_STATE__ 深搜 note 详情
  （标题/描述/互动数/作者/图文 imageList 封面/视频）；
- 评论区：从 DOM 抓取（小红书评论接口带 X-S 风控签名，直接 fetch 会 500，
  页面已渲染评论区，滚动加载后按 DOM 提取最稳）；
- 区域定位：作者卡片（昵称）用 DOM 精确定位，互动数字从 meta 精确拿。

用法（由 extract.py 按平台名动态加载）::

    from helper import xiaohongshu
    xiaohongshu.prepare_page(page, viewport=(1920, 1080))
    meta = xiaohongshu.fetch_meta_page(page)
    comments = xiaohongshu.fetch_comments_page(page, count=10)
    bbox = xiaohongshu.locate_region(page, "author_info")
"""
from __future__ import annotations

from typing import Any

from playwright.sync_api import Page

from .capture import widen_viewport

PLATFORM = "xiaohongshu"
NAME = "小红书网页版"


# ---------------------------------------------------------------------------
# 页面准备：视口放大 + 关闭登录弹窗
# ---------------------------------------------------------------------------

# 关闭/隐藏登录弹窗：小红书游客页会弹「登录」引导；按「含登录 + 关闭按钮」特征定位隐藏。
_DISMISS_JS = r"""
(() => {
  let clicked = 0, hidden = 0;
  const targets = Array.from(document.querySelectorAll('body *')).filter((el) => {
    try {
      if (el.offsetParent === null) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 260 || r.height < 140) return false;
      const t = (el.innerText || '').trim();
      return t.includes('登录') && (t.includes('扫码') || t.includes('验证码') || t.includes('手机号'));
    } catch (e) { return false; }
  });
  for (const el of targets) {
    const close = el.querySelector('[aria-label*="close" i],[class*="close" i],[class*="Close" i]');
    if (close) { try { close.click(); clicked++; } catch (e) {} }
    try { el.style.display = 'none'; hidden++; } catch (e) {}
    try { if (el.parentElement) el.parentElement.style.display = 'none'; } catch (e) {}
  }
  return {clicked, hidden};
})()
"""


def dismiss_modal(page: Page) -> dict[str, Any]:
    """关闭/隐藏页面登录弹窗等遮罩。"""
    res = page.evaluate(_DISMISS_JS)
    return res if isinstance(res, dict) else {"clicked": 0, "hidden": 0}


def prepare_page(page: Page, viewport: tuple[int, int] | None = None) -> None:
    """页面就绪：放大视口。

    小红书详情页的右栏（作者卡/评论区）文本常含「登录+扫码」，宽泛的登录弹窗
    隐藏启发式会误隐藏整个右栏（实测 display:none 后昵称/评论全部消失），
    故这里**不做** dismiss_modal；页面本身不弹登录时数据可正常读取。
    """
    if viewport:
        widen_viewport(page, viewport[0], viewport[1])


# ---------------------------------------------------------------------------
# 结构化元数据（__INITIAL_STATE__ 深搜 note）
# ---------------------------------------------------------------------------

_FETCH_NOTE_META_JS = r"""
(async () => {
  const id = (location.pathname.match(/\/explore\/([0-9a-f]+)/) || [])[1] || '';
  const st = window.__INITIAL_STATE__;
  let note = null;
  const deep = (node, depth) => {
    if (depth > 7 || !node || typeof node !== 'object') return;
    if (node.note && node.note.type !== undefined && node.note.title !== undefined && !note) note = node.note;
    for (const k in node) {
      try { if (node[k] && typeof node[k] === 'object') deep(node[k], depth + 1); } catch (e) {}
    }
  };
  try { deep(st, 0); } catch (e) {}
  if (!note) return {ok:false, reason:'no note in __INITIAL_STATE__'};

  const n = note;
  const info = n.interactInfo || {};
  const user = n.user || {};
  const video = n.video || {};
  const img0 = (n.imageList || [])[0] || {};
  const url0 = (x) => (x && x.url) || '';
  const uList = (x) => (Array.isArray(x) ? (x[0] && (x[0].url || x[0].urlDefault || x[0].masterUrl) || '') : (x && (x.url || x.urlDefault) || ''));
  const s = (v) => (v == null ? '' : String(v));

  // 视频地址：小红书 note.video.url 为数组
  const videoUrl = (video.url && video.url[0]) ? (video.url[0].url || video.url[0].urlDefault || '') : '';
  const videoCover = uList(video.cover) || uList(video.coverUrl) || '';

  return {
    ok: true,
    meta: {
      note_id: n.noteId || id,
      note_type: n.type || '',            // normal=图文 / video=视频
      title: s(n.title),
      desc: s(n.desc),
      liked_count: s(info.likedCount),      // 点赞
      collected_count: s(info.collectedCount),  // 收藏
      commented_count: s(info.commentedCount),  // 评论（可能为空，需 DOM）
      shared_count: s(info.shareCount),        // 分享
      create_time_ms: s(n.time),               // 发布时间（毫秒）
      ip_location: s(n.ipLocation) || '',
      // 封面：图文取第一张图，视频取视频封面
      cover: img0.urlDefault || img0.url || videoCover || uList(n.cover),
      image_count: (n.imageList || []).length,
      image_list: (n.imageList || []).slice(0, 9).map((x) => x.urlDefault || x.url || x.masterUrl || ''),
      // 视频
      video_url: videoUrl,
      video_duration_ms: s(video.duration && video.duration > 0 ? video.duration * 1000 : ''),
      video_ratio: s(video.ratio) || '',
      video_width: s(video.width), video_height: s(video.height),
      // 作者
      author: {
        nickname: user.nickname || '',
        user_id: user.userId || '',
        avatar_url: uList(user.avatar) || '',
        red_id: s(user.redId) || '',
      },
    },
  };
})()
"""


def fetch_meta_page(page: Page) -> dict[str, Any] | None:
    """抽取笔记结构化元数据，取不到返回 None。"""
    res = page.evaluate(_FETCH_NOTE_META_JS)
    if not isinstance(res, dict) or not res.get("ok"):
        return None
    return res["meta"]


# ---------------------------------------------------------------------------
# 评论区：从 DOM 抓取（接口带 X-S 签名，直接 fetch 会 500）
# ---------------------------------------------------------------------------

# 滚动到底触发评论区懒加载，再从 DOM 的 [class*="comment-item"] 精确提取评论
# （昵称/正文/时间/赞数/作者回复/置顶）。
_FETCH_COMMENTS_DOM_JS = r"""
(async () => {
  for (let i = 0; i < 5; i++) {
    window.scrollTo(0, document.body.scrollHeight);
    await new Promise((r) => setTimeout(r, 600));
  }
  const seen = new Set();
  const list = [];
  document.querySelectorAll('[class*="comment-item"]').forEach((n) => {
    const t = (n.innerText || '').trim();
    if (t.length < 6) return;
    const lines = t.split('\n').map((x) => x.trim()).filter(Boolean);
    let bodyStart = -1;
    for (let i = 0; i < lines.length; i++) {
      if (/^\d{4}-\d{2}-\d{2}/.test(lines[i])) { bodyStart = i; break; }
    }
    if (bodyStart < 1) return;
    const nickname = lines[0];
    const body = lines.slice(1, bodyStart).filter((x) => x !== '作者').join(' ');
    if (!body) return;
    const time = lines[bodyStart];
    const likes = lines.slice(bodyStart + 1).find((x) => /^[0-9]{1,6}$/.test(x)) || '';
    const key = nickname + '|' + body;
    if (seen.has(key)) return;
    seen.add(key);
    list.push({
      text: body,
      user_name: nickname,
      is_top: t.includes('置顶') ? 1 : 0,
      is_author: t.includes('作者') ? 1 : 0,   // 作者回复
      create_time: time,
      like_count: likes,
    });
  });
  return {ok: true, comments: list};
})()
"""


def fetch_comments_page(page: Page, count: int = 10) -> list[dict[str, Any]]:
    """从 DOM 抓取笔记评论区前 N 条（含置顶/作者标识），取不到返回空列表。"""
    res = page.evaluate(_FETCH_COMMENTS_DOM_JS)
    if not isinstance(res, dict) or not res.get("ok"):
        return []
    comments = res.get("comments") or []
    # 置顶优先，再补普通
    comments.sort(key=lambda c: -c.get("is_top", 0))
    return comments[:count]


# ---------------------------------------------------------------------------
# 区域定位：作者卡片（昵称）DOM 精确裁剪
# ---------------------------------------------------------------------------

# 作者卡片：定位「昵称」文本节点（不含评论区正文），向上并入头像/关注按钮。
_LOCATE_AUTHOR_JS = r"""
(() => {
  const nid = '__NICK__';
  // 选「最靠上」的可见昵称节点（顶部作者卡，而非评论区作者回复）
  let nickNode = null, bestTop = Infinity;
  document.querySelectorAll('div,span,a,p').forEach((el) => {
    const t = (el.innerText || '').trim();
    if (t !== nid) return;
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0 && el.offsetParent !== null && r.top < bestTop) { bestTop = r.top; nickNode = el; }
  });
  if (!nickNode) {
    // 退而求其次：含昵称的可见小容器（不含评论正文「回复」），同样取最靠上
    document.querySelectorAll('div,span,section').forEach((el) => {
      const t = (el.innerText || '').trim();
      if (!t.includes(nid) || t.includes('回复') || t.length >= 60) return;
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && el.offsetParent !== null && r.top < bestTop) { bestTop = r.top; nickNode = el; }
    });
  }
  if (!nickNode) return null;
  const r = nickNode.getBoundingClientRect();
  const m = 16;
  // 向上并入作者卡片（头像在左、关注按钮在下，取包含昵称的可见容器）
  let card = null, best = Infinity;
  document.querySelectorAll('div,section').forEach((el) => {
    const rr = el.getBoundingClientRect();
    if (rr.width > 0 && rr.height > 0 && rr.width > 140 && rr.width < 460 && rr.height < 400) {
      if (rr.top <= r.top + 6 && rr.bottom >= r.bottom - 6 && rr.left <= r.left + 4 && rr.right >= r.right - 4) {
        const a = rr.width * rr.height;
        if (a < best) { best = a; card = rr; }
      }
    }
  });
  const box = card || r;
  return {
    x1: Math.max(0, Math.round(box.left) - m),
    y1: Math.max(0, Math.round(box.top) - m),
    x2: Math.round(box.right) + m,
    y2: Math.round(box.bottom) + m,
    vw: window.innerWidth,
    vh: window.innerHeight,
  };
})()
"""


def locate_region(page: Page, name: str) -> dict[str, Any] | None:
    """用 DOM 定位指定区域的像素框。

    支持 ``author_info``（作者卡片，内部取 meta.author.nickname）。其他区域返回
    None，由 extract.py 回退到 platforms.json 归一化坐标。
    """
    if name != "author_info":
        return None
    nick = ""
    try:
        m = fetch_meta_page(page)
        if m:
            nick = m.get("author", {}).get("nickname") or ""
    except Exception:
        pass
    if not nick:
        return None
    try:
        res = page.evaluate(_LOCATE_AUTHOR_JS.replace("__NICK__", nick))
    except Exception:
        return None
    if not isinstance(res, dict):
        return None
    return res
