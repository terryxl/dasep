"""快手平台适配器（kuaishou）。

快手 PC 详情页没有像抖音/小红书那样的内嵌 JSON（__INITIAL_STATE__ 为空，
__APOLLO_STATE__ 只有首页配置，graphql 只返回评论区 visionCommentList），
因此：
- 结构化元数据：从 DOM 提取（作者卡：昵称+发帖时间+关注；标题配文；互动点赞数；视频时长）；
- 评论区：从 DOM 抓取（昵称 + 相对时间 + 正文），或兜底 graphql 评论；
- 区域定位：作者卡（右侧栏顶部，含昵称/时间/关注）用 DOM 精确裁剪；
- 视频：走通用 capture_video_stream（播放中捕获，页面内 <video>）。

用法（由 extract.py 按平台名动态加载）::

    from helper import kuaishou
    kuaishou.prepare_page(page, viewport=(1920, 1080))
    meta = kuaishou.fetch_meta_page(page)
    comments = kuaishou.fetch_comments_page(page, count=10)
    bbox = kuaishou.locate_region(page, "author_info")
"""
from __future__ import annotations

from typing import Any

from playwright.sync_api import Page

from .capture import widen_viewport

PLATFORM = "kuaishou"
NAME = "快手网页版"


# ---------------------------------------------------------------------------
# 页面准备：视口放大（不 dismiss，快手右栏含关注等文本，宽泛隐藏会误伤）
# ---------------------------------------------------------------------------


def prepare_page(page: Page, viewport: tuple[int, int] | None = None) -> None:
    """页面就绪：放大视口。快手不做登录弹窗隐藏（避免误伤右侧栏）。"""
    if viewport:
        widen_viewport(page, viewport[0], viewport[1])


# ---------------------------------------------------------------------------
# 结构化元数据（DOM 提取）
# ---------------------------------------------------------------------------

# 从 DOM 提取：作者卡（昵称+发帖时间+关注）、标题配文、互动点赞数、视频时长、封面。
_FETCH_META_JS = r"""
(() => {
  const id = (location.pathname.match(/\/short-video\/([0-9a-zA-Z]+)/) || [])[1] || '';
  const txt = (el) => (el && (el.innerText || '').trim()) || '';
  const t = document.body.innerText || '';

  // 1) 作者卡：定位「关注/＋关注」按钮，向上取作者卡容器
  let authorCard = null;
  const btn = Array.from(document.querySelectorAll('button,span,div')).find((el) => {
    const x = txt(el); return x === '+关注' || x === '关注';
  });
  if (btn) {
    let p = btn;
    for (let i = 0; i < 5 && p; i++) {
      p = p.parentElement;
      if (!p) break;
      const s = txt(p);
      if (s.length >= 2 && s.length < 80 && /关注/.test(s) && (s.split('\n').length <= 4)) {
        authorCard = p; break;
      }
    }
  }
  let author = '', publish_time = '';
  if (authorCard) {
    const lines = txt(authorCard).split('\n').map((x) => x.trim()).filter(Boolean);
    author = lines[0] || '';
    publish_time = lines.find((x) => /^(刚刚|[0-9]+(分钟|小时|天|周|月|年)前)$/.test(x)) || '';
    if (author === '关注' && lines[1]) author = lines[1];
  }

  // 2) 标题配文：作者卡下方、评论输入框「说点什么」上方的文本块（常含 #话题）
  let caption = '';
  const inputLike = Array.from(document.querySelectorAll('div,span,input,textarea')).find((el) => {
    const x = txt(el); return x === '说点什么...' || x === '说点什么' || (el.tagName === 'TEXTAREA');
  });
  const capBlock = (() => {
    if (!authorCard) return null;
    let node = authorCard.parentElement;
    let depth = 0;
    while (node && depth < 4) {
      const s = txt(node);
      if (s.length > 10 && s.length < 500 && /#/.test(s)) return node;
      node = node.parentElement; depth++;
    }
    return null;
  })();
  if (capBlock) {
    caption = txt(capBlock).split('\n').map((x) => x.trim()).filter(Boolean)
      .filter((x) => !/关注|赞|分享|不感兴趣|举报|说点什么/.test(x)).join(' ').slice(0, 300);
  } else {
    const m = t.match(/([^\n]{6,120}?#[^\n]{0,120})/);
    caption = m ? m[1].trim().slice(0, 300) : '';
  }

  // 3) 点赞数：互动行「数字 + 分享」前的数字
  let liked = '';
  const shareEl = Array.from(document.querySelectorAll('div,span')).find((el) => txt(el) === '分享');
  if (shareEl) {
    let p = shareEl.parentElement;
    let d = 0;
    while (p && d < 4) {
      const s = txt(p);
      const m = s.match(/([0-9][0-9.,万]*)\s*(分享|不感兴趣)/);
      if (m) { liked = m[1]; break; }
      p = p.parentElement; d++;
    }
  }

  // 4) 视频时长 + 封面
  const v = document.querySelector('video');
  let duration_ms = '', cover = '';
  if (v) {
    if (v.duration && isFinite(v.duration)) duration_ms = String(Math.round(v.duration * 1000));
    const tlen = t.match(/00:\d{2}\s*\/\s*(\d{2}):(\d{2})/);
    if (!duration_ms && tlen) duration_ms = String((parseInt(tlen[1]) * 60 + parseInt(tlen[2])) * 1000);
    cover = v.poster || '';
  }
  if (!cover) {
    const img = document.querySelector('img[src*="kwaicdn"],img[src*="gifshow"],img[src*="wximg"]');
    if (img) cover = img.currentSrc || img.src || '';
  }

  // 5) 评论数：评论区顶部「评论 xxx」
  let comment_count = '';
  const cm = t.match(/评论\s*([0-9.,万]+)/);
  if (cm) comment_count = cm[1];

  return {ok: true, meta: {
    photo_id: id,
    author: {nickname: author || '', publish_time: publish_time || ''},
    caption: caption || '',
    liked_count: liked || '',
    comment_count: comment_count || '',
    collected_count: '', shared_count: '',
    video_duration_ms: duration_ms || '',
    cover: cover || '',
    create_time_text: publish_time || '',
  }};
})()
"""


def fetch_meta_page(page: Page) -> dict[str, Any] | None:
    """从 DOM 提取快手视频元数据，取不到返回 None。"""
    res = page.evaluate(_FETCH_META_JS)
    if not isinstance(res, dict) or not res.get("ok"):
        return None
    return res["meta"]


# ---------------------------------------------------------------------------
# 评论区：DOM 抓取（昵称 + 相对时间 + 正文）
# ---------------------------------------------------------------------------

# 快手评论容器：每条含「昵称 + 相对时间 + 正文」，按时间标记定位并解析。
_FETCH_COMMENTS_JS = r"""
(() => {
  const timeRe = /(刚刚|[0-9]+(分钟|小时|天|周|月|年)前)/;
  // 排除标题/互动行/评论输入框等含操作词的容器
  const opRe = /关注|分享|不感兴趣|举报|取消|发送|说点什么|查看更多回复|展开/;
  const seen = new Set();
  const list = [];
  const nodes = document.querySelectorAll('div,section');
  for (const n of nodes) {
    const t = (n.innerText || '').trim();
    if (t.length < 8 || t.length > 600) continue;
    if (!timeRe.test(t)) continue;
    if (opRe.test(t)) continue;   // 操作行不是评论
    const lines = t.split('\n').map((x) => x.trim()).filter(Boolean);
    let timeIdx = -1;
    for (let i = 0; i < lines.length; i++) { if (timeRe.test(lines[i])) { timeIdx = i; break; } }
    if (timeIdx < 0 || timeIdx >= lines.length - 1) continue;
    const nickname = lines[0];
    if (nickname.length > 20) continue;   // 昵称不能过长
    const time = lines[timeIdx];
    let body = lines.slice(timeIdx + 1).filter((x) => !/^(回复|赞|查看[0-9]+条回复)$/.test(x)).join(' ');
    if (!body) continue;
    const key = nickname + '|' + body;
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({text: body.slice(0, 300), user_name: nickname,
               create_time: time, is_top: t.includes('置顶') ? 1 : 0,
               is_author: 0, like_count: ''});
  }
  return {ok: true, comments: list};
})()
"""


def fetch_comments_page(page: Page, count: int = 10) -> list[dict[str, Any]]:
    """从 DOM 抓取快手评论区前 N 条，取不到返回空列表。"""
    res = page.evaluate(_FETCH_COMMENTS_JS)
    if not isinstance(res, dict) or not res.get("ok"):
        return []
    return (res.get("comments") or [])[:count]


# ---------------------------------------------------------------------------
# 区域定位：作者卡（右侧栏顶部）
# ---------------------------------------------------------------------------

# 作者卡：定位「关注」按钮所在的作者卡容器，返回像素框。
_LOCATE_AUTHOR_JS = r"""
(() => {
  const txt = (el) => (el && (el.innerText || '').trim()) || '';
  let card = null, cardText = '';
  const btn = Array.from(document.querySelectorAll('button,span,div')).find((el) => {
    const x = txt(el); return x === '+关注' || x === '关注';
  });
  if (btn) {
    let p = btn;
    for (let i = 0; i < 5 && p; i++) {
      p = p.parentElement;
      if (!p) break;
      const s = txt(p);
      if (s.length >= 2 && s.length < 80 && /关注/.test(s) && (s.split('\n').length <= 4)) {
        card = p; cardText = s; break;
      }
    }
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

    支持 ``author_info``（作者卡）。其他区域返回 None，由 extract.py 回退到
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
