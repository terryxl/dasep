"""好看视频平台适配器（haokan / Baidu）。

好看视频详情页无全局内嵌 JSON（无 __INITIAL_STATE__/json-ld），但标题/作者/
播放数/发布时间/评论数、视频直链、评论区均渲染在 DOM，因此：
- 结构化元数据：从 DOM 文本提取（标题、作者、播放数、时间、评论数、视频直链、封面）；
- 评论区：DOM 抓取（``[class*="comment"]`` 下的昵称+内容+赞）；
- 区域定位：作者/互动区用 DOM 定位（找含「次播放」的信息行所在容器）；
- 视频：有直链（bdstatic.com）可主动下载，也可走通用 capture_video_stream。

用法（由 extract.py 按平台名动态加载）::

    from helper import haokan
    haokan.prepare_page(page, viewport=(1920, 1080))
    meta = haokan.fetch_meta_page(page)
    comments = haokan.fetch_comments_page(page, count=10)
    bbox = haokan.locate_region(page, "author_info")
"""
from __future__ import annotations

from typing import Any

from playwright.sync_api import Page

from .capture import widen_viewport

PLATFORM = "haokan"
NAME = "好看视频"


def prepare_page(page: Page, viewport: tuple[int, int] | None = None) -> None:
    """页面就绪：关掉 VIP 二维码弹窗（full-screen-container），放大视口，起播视频。

    好看视频未登录会弹「畅享VIP权益」扫码弹窗遮挡标题/作者区，先移除。
    """
    if viewport:
        widen_viewport(page, viewport[0], viewport[1])
    try:
        page.evaluate(
            "(() => {"
            "  document.querySelectorAll('[class*=\"full-screen-container\"],"
            "    [class*=\"full-screen-content-modal\"]').forEach(el => {"
            "    const t = (el.innerText || '') + ' ' + (el.className || '');"
            "    if (/畅享VIP权益|个性化推荐更懂你|好看App扫码/.test(t)) el.remove();"
            "  });"
            "  const v = document.querySelector('video');"
            "  if (v) { v.muted = false; if (v.paused) v.play().catch(()=>{}); }"
            "})()"
        )
    except Exception:
        pass


# ---------------------------------------------------------------------------
# 结构化元数据（DOM 文本提取，零请求）
# ---------------------------------------------------------------------------

_FETCH_META_JS = r"""
(() => {
  const t = document.body.innerText || '';
  const vid = (location.href.match(/vid=(\d+)/) || [])[1] || '';
  // 标题用 document.title（可靠，去掉尾部「,分类,好看视频」）
  const title = (document.title || '').replace(/,.*好看视频$/, '').trim();

  // 信息栏：video 下方含「万次播放」的容器（排除推荐列表）
  const v = document.querySelector('video');
  let vbot = 0;
  if (v) { const r = v.getBoundingClientRect(); vbot = r.bottom; }
  let infoEl = null, best = 1e9;
  document.querySelectorAll('div,span').forEach((n) => {
    const s = (n.innerText || '').trim();
    if (/万?次播放/.test(s) && s.length < 80) {
      const r = n.getBoundingClientRect();
      if (vbot && r.top >= vbot && Math.abs(r.top - vbot) < best) { best = Math.abs(r.top - vbot); infoEl = n; }
    }
  });
  let play = '', pubtime = '', comment_count = '', like_count = '';
  if (infoEl) {
    const s = (infoEl.innerText || '').trim();
    const m = s.match(/([\d.]+万?次播放)\s*[|·]?\s*([\d年月日]+)?/);
    if (m) { play = m[1]; pubtime = m[2] || ''; }
    const nums = s.split('\n').map((x) => x.trim()).filter((x) => /^\d+$/.test(x));
    comment_count = nums[0] || '';
    like_count = nums[1] || '';
  }

  // 作者：找「关注」按钮所在的作者卡（昵称 + 关注）
  let author = '';
  const fol = Array.from(document.querySelectorAll('button,span,div,a'))
    .find((el) => (el.innerText || '').trim() === '关注');
  if (fol) {
    let c = fol;
    for (let i = 0; i < 5 && c; i++) {
      c = c.parentElement;
      const s = (c.innerText || '').trim();
      if (s.length >= 2 && s.length < 60 && /关注/.test(s) && s.split('\n').length <= 3) {
        const lines = s.split('\n').map((x) => x.trim()).filter(Boolean);
        if (lines[0] && lines[0] !== '关注') author = lines[0];
        break;
      }
    }
  }

  const video_src = v ? (v.currentSrc || v.src || '') : '';
  const cover = v ? (v.poster || '') : '';
  return {ok: true, meta: {
    vid: vid,
    title: title.slice(0, 300),
    desc: title.slice(0, 2000),
    author: {nickname: author || ''},
    play_count: play || '',
    comment_count: comment_count || '',
    like_count: like_count || '',
    publish_time_text: pubtime || '',
    video_src: video_src || '',
    cover: cover || '',
  }};
})()
"""


def fetch_meta_page(page: Page) -> dict[str, Any] | None:
    """从 DOM 提取好看视频元数据，取不到返回 None。"""
    res = page.evaluate(_FETCH_META_JS)
    if not isinstance(res, dict) or not res.get("ok"):
        return None
    return res["meta"]


# ---------------------------------------------------------------------------
# 评论区：DOM 抓取（昵称 + 内容 + 赞）
# ---------------------------------------------------------------------------

_FETCH_COMMENTS_JS = r"""
async () => {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  // 滚动到底部触发评论区懒加载
  for (let i = 0; i < 8; i++) { window.scrollBy(0, window.innerHeight); await sleep(600); }
  await sleep(1500);
  const seen = new Set();
  const list = [];
  const containers = document.querySelectorAll('[class*="comment-content"]');
  for (const n of containers) {
    const t = (n.innerText || '').trim();
    if (t.length < 4 || t.length > 500) continue;
    let card = n;
    for (let i = 0; i < 5 && card; i++) {
      const s = (card.innerText || '').trim();
      if (s.length > 8 && s.length < 400) break;
      card = card.parentElement;
    }
    const full = (card ? (card.innerText || '').trim() : t);
    if (!full) continue;
    const lines = full.split('\n').map((x) => x.trim()).filter(Boolean);
    const body = lines[lines.length - 1] || t;
    const key = full.slice(0, 40);
    if (seen.has(key) || body.length < 2) continue;
    seen.add(key);
    list.push({text: body.slice(0, 300), user_name: lines[0] || '',
               create_time: '', like_count: '', is_top: 0, is_author: 0});
  }
  window.scrollTo(0, 0);
  return {ok: true, comments: list};
}
"""


def fetch_comments_page(page: Page, count: int = 10) -> list[dict[str, Any]]:
    """从 DOM 抓取好看视频评论区前 N 条，取不到返回空列表。"""
    try:
        res = page.evaluate(_FETCH_COMMENTS_JS)
    except Exception:
        return []
    if not isinstance(res, dict) or not res.get("ok"):
        return []
    return (res.get("comments") or [])[:count]


# ---------------------------------------------------------------------------
# 区域定位：作者/互动信息区
# ---------------------------------------------------------------------------

# 定位含「次播放」的信息行所在容器，向上并入作者/互动区。
_LOCATE_INFO_JS = r"""
(() => {
  const txt = (el) => (el && (el.innerText || '').trim()) || '';
  let el = null;
  document.querySelectorAll('div,span').forEach((n) => {
    const s = txt(n);
    if (/万?次播放/.test(s) && s.length < 60 && !el) el = n;
  });
  if (!el) return null;
  let card = el;
  for (let i = 0; i < 5 && card; i++) {
    const s = txt(card);
    if (s.length >= 8 && s.length < 300 && /万?次播放/.test(s)) break;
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
    """用 DOM 定位信息区（作者+播放+时间+评论）。

    支持 ``author_info`` / ``interact_data``（同一信息区）。其他返回 None 由
    extract.py 回退到 platforms.json 归一化坐标。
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
