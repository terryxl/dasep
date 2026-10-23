"""微博视频平台适配器（weibo）。

微博视频页（weibo.com/tv/show/... 或 video.weibo.com/show?fid=...）无全局内嵌
JSON，但标题/作者/观看数/发布时间/互动数、视频直链、评论区均渲染在 DOM，因此：
- 结构化元数据：从 DOM 文本 + document.title 提取（标题、作者、观看数、时间、视频直链）；
- 评论区：DOM 抓取（``Comments_wrap`` 容器下的「昵称:正文 + 时间 + 赞数」条目）；
- 视频：有直链（sinaimg.cn）可主动下载，也可走通用 capture_video_stream。

用法（由 extract.py 按平台名动态加载）::

    from helper import weibo
    weibo.prepare_page(page, viewport=(1920, 1080))
    meta = weibo.fetch_meta_page(page)
    comments = weibo.fetch_comments_page(page, count=10)
"""
from __future__ import annotations

from typing import Any

from playwright.sync_api import Page

from .capture import widen_viewport

PLATFORM = "weibo"
NAME = "微博视频"


def prepare_page(page: Page, viewport: tuple[int, int] | None = None) -> None:
    """页面就绪：放大视口，起播视频。微博顶部有登录入口但可浏览，不做隐藏。"""
    if viewport:
        widen_viewport(page, viewport[0], viewport[1])
    try:
        page.evaluate(
            "(() => { const v = document.querySelector('video');"
            "  if (v) { v.muted = false; if (v.paused) v.play().catch(()=>{}); } })()"
        )
    except Exception:
        pass


# ---------------------------------------------------------------------------
# 结构化元数据（DOM + document.title，零请求）
# ---------------------------------------------------------------------------

_FETCH_META_JS = r"""
(() => {
  const t = document.body.innerText || '';
  const titleDoc = (document.title || '').trim();
  // 标题：document.title 去掉「 - @xx 的视频 - 视频 - 微博」尾巴
  let title = titleDoc.replace(/\s*-\s*@[^@\-\s]+.*$/, '').trim();
  // 作者：@ 后的昵称
  const authorM = titleDoc.match(/@([^@\-\s]{1,30})/);
  const author = authorM ? authorM[1] : '';
  // 观看数 + 发布时间：如「13.5万次观看 · 8年前」
  const vt = t.match(/([\d.]+万?次观看)\s*[·|]\s*([\d]+年?前)/);
  const play = vt ? vt[1] : '';
  const pubtime = vt ? vt[2] : '';
  // 视频直链 + 封面
  const v = document.querySelector('video');
  const video_src = v ? (v.currentSrc || v.src || '') : '';
  const cover = v ? (v.poster || '') : '';
  return {ok: true, meta: {
    title: title.slice(0, 300),
    desc: title.slice(0, 2000),
    author: {nickname: author || ''},
    play_count: play || '',
    publish_time_text: pubtime || '',
    video_src: video_src || '',
    cover: cover || '',
  }};
})()
"""


def fetch_meta_page(page: Page) -> dict[str, Any] | None:
    """从 DOM 提取微博视频元数据，取不到返回 None。"""
    res = page.evaluate(_FETCH_META_JS)
    if not isinstance(res, dict) or not res.get("ok"):
        return None
    return res["meta"]


# ---------------------------------------------------------------------------
# 评论区：DOM 抓取（昵称:正文 + 时间 + 赞数）
# ---------------------------------------------------------------------------

_FETCH_COMMENTS_JS = r"""
async () => {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  // 滚动到底部，触发评论区懒加载
  for (let i = 0; i < 6; i++) { window.scrollBy(0, window.innerHeight); await sleep(500); }
  await sleep(1500);
  const seen = new Set();
  const list = [];
  const wraps = document.querySelectorAll('[class*="Comments_wrap"], [class*="Detail_comment"]');
  for (const wrap of wraps) {
    const nodes = wrap.querySelectorAll('div, span, li');
    for (const el of nodes) {
      const full = (el.innerText || '').trim();
      if (full.length < 8 || full.length > 400) continue;
      const lines = full.split('\n').map((x) => x.trim()).filter(Boolean);
      const tIdx = lines.findIndex((l) => /\d{4}-\d{1,2}-\d{1,2}/.test(l) || /^\d+年?前$/.test(l));
      if (tIdx < 0 || tIdx >= lines.length) continue;
      const head = lines.slice(0, tIdx).join(' ');
      const nm = head.match(/^([^:：]{1,20})[:：](.*)$/);
      if (!nm) continue;
      const key = nm[1] + '|' + nm[2].slice(0, 20);
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({text: (nm[2] || '').slice(0, 300), user_name: nm[1],
                 create_time: lines[tIdx], like_count: lines[tIdx + 1] || '',
                 is_top: /置顶/.test(full) ? 1 : 0, is_author: 0});
    }
  }
  window.scrollTo(0, 0);
  return {ok: true, comments: list};
}
"""


def fetch_comments_page(page: Page, count: int = 10) -> list[dict[str, Any]]:
    """从 DOM 抓取微博视频评论区前 N 条，取不到返回空列表。"""
    try:
        res = page.evaluate(_FETCH_COMMENTS_JS)
    except Exception:
        return []
    if not isinstance(res, dict) or not res.get("ok"):
        return []
    return (res.get("comments") or [])[:count]


# ---------------------------------------------------------------------------
# 区域定位：信息区（含「次观看」的容器）
# ---------------------------------------------------------------------------

_LOCATE_INFO_JS = r"""
(() => {
  let el = null;
  document.querySelectorAll('div,span').forEach((n) => {
    const s = (n.innerText || '').trim();
    if (/万?次观看/.test(s) && s.length < 80 && !el) el = n;
  });
  if (!el) return null;
  let card = el;
  for (let i = 0; i < 5 && card; i++) {
    const s = (card.innerText || '').trim();
    if (s.length >= 8 && s.length < 300 && /万?次观看/.test(s)) break;
    card = card.parentElement;
  }
  if (!card) return null;
  const r = card.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return null;
  const m = 12;
  return {
    x1: Math.max(0, Math.round(r.left) - m),
    y1: Math.max(0, Math.round(r.top) - m),
    x2: Math.round(r.right) + m,
    y2: Math.round(r.bottom) + m,
    vw: window.innerWidth,
    vh: window.innerHeight,
  };
})()
"""


def locate_region(page: Page, name: str) -> dict[str, Any] | None:
    """用 DOM 定位信息区（观看数/标题/作者）。

    支持 ``author_info`` / ``interact_data``。其他返回 None 由 extract.py 回退到
    platforms.json 归一化坐标。
    """
    if name not in ("author_info", "interact_data"):
        return None
    try:
        res = page.evaluate(_LOCATE_INFO_JS)
    except Exception:
        return None
    if not isinstance(res, dict):
        return None
    return res
