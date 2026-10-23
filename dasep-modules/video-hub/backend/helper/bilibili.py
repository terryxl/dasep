"""哔哩哔哩平台适配器（bilibili）。

B 站 PC 视频页把视频元数据内嵌在 ``window.__INITIAL_STATE__.videoData``
（title / desc / stat / owner / pic / pubdate / duration / bvid / aid / cid），
因此结构化元数据直接从页面内嵌 JSON 读取，零额外请求、不调 API。
- 评论区：DOM 抓取（``[class*="reply-item"]``），先滚动加载再解析；
- 区域定位：作者区（视频下方 up 信息卡）用 DOM 定位；
- 视频：走通用 capture_video_stream（播放中捕获；B 站播放器默认不自动起播，
  prepare_page 里点击播放按钮起播）。

用法（由 extract.py 按平台名动态加载）::

    from helper import bilibili
    bilibili.prepare_page(page, viewport=(1920, 1080))
    meta = bilibili.fetch_meta_page(page)
    comments = bilibili.fetch_comments_page(page, count=10)
    bbox = bilibili.locate_region(page, "author_info")
"""
from __future__ import annotations

import datetime
from typing import Any

from playwright.sync_api import Page

from .capture import widen_viewport

PLATFORM = "bilibili"
NAME = "哔哩哔哩"


# ---------------------------------------------------------------------------
# 页面准备：放大视口 + 点击播放（B 站默认不自动起播）
# ---------------------------------------------------------------------------


def prepare_page(page: Page, viewport: tuple[int, int] | None = None) -> None:
    """页面就绪：放大视口，点击播放按钮让视频起播（供录音/捕获用）。

    不做登录弹窗隐藏：B 站页面含大量「登录」文本，宽泛隐藏会误伤信息栏。
    """
    if viewport:
        widen_viewport(page, viewport[0], viewport[1])
    try:
        page.evaluate(
            "(() => {"
            "  const v = document.querySelector('video');"
            "  if (v) { v.muted = false; if (v.paused) v.play().catch(()=>{}); }"
            "  const btns = document.querySelectorAll('.bpx-player-ctrl-play,"
            "    .bpx-player-start, .squirtle-video-play, .player-video-start button,"
            "    [class*=\"play\"]');"
            "  for (const b of btns) { if (b && b.offsetWidth > 0 && b.offsetHeight > 0) { b.click(); break; } }"
            "})()"
        )
    except Exception:
        pass


# ---------------------------------------------------------------------------
# 结构化元数据（__INITIAL_STATE__.videoData，内嵌 JSON，零请求）
# ---------------------------------------------------------------------------

_FETCH_META_JS = r"""
(() => {
  const st = window.__INITIAL_STATE__;
  if (!st || !st.videoData) return {ok: false};
  const vd = st.videoData;
  const stat = vd.stat || {};
  const owner = vd.owner || {};
  const bvid = (location.pathname.match(/\/video\/(BV[0-9A-Za-z]+)/) || [])[1] || vd.bvid || '';
  const pic = (vd.pic || '');
  return {ok: true, meta: {
    bvid: bvid,
    aid: vd.aid || '',
    cid: vd.cid || '',
    title: (vd.title || '').slice(0, 300),
    desc: (vd.desc || '').slice(0, 2000),
    tname: vd.tname || '',
    pubdate: vd.pubdate || 0,
    duration_s: vd.duration || 0,
    cover: pic.startsWith('//') ? 'https:' + pic : pic,
    author: {
      nickname: owner.name || '',
      mid: owner.mid || '',
      face: (owner.face || '').startsWith('//') ? 'https:' + owner.face : (owner.face || ''),
    },
    stat: {
      view: stat.view !== undefined ? String(stat.view) : '',
      like: stat.like !== undefined ? String(stat.like) : '',
      coin: stat.coin !== undefined ? String(stat.coin) : '',
      favorite: stat.favorite !== undefined ? String(stat.favorite) : '',
      share: stat.share !== undefined ? String(stat.share) : '',
      reply: stat.reply !== undefined ? String(stat.reply) : '',
      danmaku: stat.danmaku !== undefined ? String(stat.danmaku) : '',
    },
  }};
})()
"""


def fetch_meta_page(page: Page) -> dict[str, Any] | None:
    """从 __INITIAL_STATE__.videoData 提取 B 站视频元数据，取不到返回 None。"""
    res = page.evaluate(_FETCH_META_JS)
    if not isinstance(res, dict) or not res.get("ok"):
        return None
    meta = res["meta"]
    # pubdate（Unix 秒）转可读时间
    try:
        ts = int(meta.get("pubdate") or 0)
        if ts > 0:
            dt = datetime.datetime.fromtimestamp(ts)
            meta["create_time_text"] = dt.strftime("%Y-%m-%d %H:%M")
            meta["create_time"] = dt.strftime("%Y-%m-%d %H:%M:%S")
        else:
            meta["create_time_text"] = ""
            meta["create_time"] = ""
    except Exception:
        meta["create_time_text"] = ""
        meta["create_time"] = ""
    return meta


# ---------------------------------------------------------------------------
# 评论区：滚动加载后 DOM 抓取（昵称 + 时间 + 正文 + 赞数）
# ---------------------------------------------------------------------------

# 先滚动几次让懒加载评论区加载出来，再解析 [class*="reply-item"]。
_SCROLL_AND_FETCH_COMMENTS_JS = r"""
async () => {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  // 滚动评论区区域：从评论区容器往上滚，触发加载更多
  for (let i = 0; i < 4; i++) {
    window.scrollTo(0, document.body.scrollHeight);
    await sleep(800);
  }
  const seen = new Set();
  const list = [];
  const items = document.querySelectorAll('[class*="reply-item"]');
  for (const it of items) {
    const txt = (sel) => { const el = it.querySelector(sel); return (el && (el.innerText || '').trim()) || ''; };
    const nickname = txt('[class*="user-name"]') || txt('[class*="reply-user"]');
    const body = txt('[class*="text"]') || txt('[class*="content"]');
    const time = txt('[class*="pubdate"]') || txt('[class*="reply-time"]');
    const like = txt('[class*="like"]') || '';
    if (!nickname || !body) continue;
    const key = nickname + '|' + body;
    if (seen.has(key)) continue;
    seen.add(key);
    const upMark = /UP主|UP 主/.test(it.innerText || '');
    const isTop = /置顶/.test(time) || !!it.querySelector('[class*="top"]');
    list.push({text: body.slice(0, 300), user_name: nickname,
               create_time: time.replace(/[()]/g, '') || '',
               like_count: like.replace(/\s/g, ''), is_author: upMark ? 1 : 0,
               is_top: isTop ? 1 : 0});
  }
  // 回滚到顶部（不影响后续）
  window.scrollTo(0, 0);
  return {ok: true, comments: list};
}
"""


def fetch_comments_page(page: Page, count: int = 10) -> list[dict[str, Any]]:
    """滚动加载后从 DOM 抓取 B 站评论区前 N 条，取不到返回空列表。"""
    try:
        res = page.evaluate(_SCROLL_AND_FETCH_COMMENTS_JS)
    except Exception:
        return []
    if not isinstance(res, dict) or not res.get("ok"):
        return []
    return (res.get("comments") or [])[:count]


# ---------------------------------------------------------------------------
# 区域定位：作者区（视频下方 up 信息卡）
# ---------------------------------------------------------------------------

# 作者区：定位 .up-name（昵称），向上并入 up 信息卡容器。
_LOCATE_AUTHOR_JS = r"""
(() => {
  const nameEl = document.querySelector('.up-name, .name, [class*="up-name"]');
  if (!nameEl) return null;
  let card = nameEl;
  for (let i = 0; i < 4 && card; i++) {
    const s = (card.innerText || '').trim();
    if (s.length >= 2 && s.length < 200 && /关注|视频|动态/.test(s)) break;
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
    """用 DOM 定位指定区域的像素框。

    支持 ``author_info``（作者区）。其他区域返回 None，由 extract.py 回退到
    platforms.json 归一化坐标。
    """
    if name != "author_info":
        return None
    try:
        res = page.evaluate(_LOCATE_AUTHOR_JS)
    except Exception:
        return None
    if not isinstance(res, dict):
        return None
    return res
