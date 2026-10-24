"""抖音平台适配器（douyin）。

抖音特有的逻辑都收在这里，方便按平台横向扩展（快手等平台照此写 kuaishou.py）：
- 页面准备：视口放大（数字不被右缘切）、关闭登录弹窗、关闭弹幕；
- 结构化元数据：aweme detail 抽取（点赞/评论/收藏/转发/发布时间/封面/作者/团购等）；
- 评论区：comment list 接口取前 N 条（含置顶 is_top）；
- 区域定位：作者统计行（用户名/粉丝/获赞）用 DOM 精确定位，不再依赖归一化坐标，
  视口漂移 / 弹幕遮挡都不影响裁剪结果。

用法（由 extract.py 按 platform 名动态加载）::

    from helper import douyin
    douyin.prepare_page(page, viewport=(1920, 1080))
    meta = douyin.fetch_meta_page(page)
    comments = douyin.fetch_comments_page(page, count=10)
    bbox = douyin.locate_region(page, "author_info")   # 返回像素框（含视口尺寸用于缩放）
"""
from __future__ import annotations

from pathlib import Path
from typing import Any

from playwright.sync_api import Page

from .capture import widen_viewport

PLATFORM = "douyin"
NAME = "抖音网页版"


# ---------------------------------------------------------------------------
# 页面准备：视口放大 + 关闭登录弹窗 + 关闭弹幕
# ---------------------------------------------------------------------------

# 关闭 / 隐藏页面上出现的登录弹窗等遮罩（点 × 关闭按钮，或直接隐藏含“登录+免费”的弹窗层）。
# 抖音网页端对游客播放会弹“登录后免费畅享高清视频”，类名不含 "login"，需按特征定位。
_DISMISS_JS = r"""
(() => {
  let clicked = 0, hidden = 0;
  const targets = Array.from(document.querySelectorAll('body *')).filter((el) => {
    try {
      if (el.offsetParent === null) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 280 || r.height < 160) return false;
      const t = (el.innerText || '').trim();
      return t.includes('登录') && (t.includes('免费') || t.includes('扫码') || t.includes('验证码'));
    } catch (e) { return false; }
  });
  for (const el of targets) {
    const close = el.querySelector('[aria-label*="close" i], [class*="close" i], [class*="Close" i]');
    if (close) { try { close.click(); clicked++; } catch (e) {} }
    try { el.style.display = 'none'; hidden++; } catch (e) {}
    try { if (el.parentElement) el.parentElement.style.display = 'none'; } catch (e) {}
  }
  return {clicked, hidden};
})()
"""


# 隐藏 / 关闭弹幕：点控制栏「清屏」按钮（最可靠），并兜底隐藏弹幕层。
# 弹幕渲染在视频区 canvas/DOM 层，作者统计行在右轨道顶部，通常不被弹幕盖住；
# 这里是防御性清理，避免弹幕恰好飘进裁剪框。
_HIDE_DANMAKU_JS = r"""
(() => {
  let n = 0;
  const els = [...document.querySelectorAll('div,span,button')].filter(
    (el) => (el.textContent || '').trim() === '清屏' && (el.textContent||'').length <= 4);
  const hit = els.length ? els[0] : null;
  if (hit) { try { hit.click(); n += 1; } catch (e) {} }
  const sel = '[class*="danmaku" i],[class*="barrage" i],[class*="Danmaku"],[class*="Barrage"]';
  document.querySelectorAll(sel).forEach((el) => {
    try { el.style.display = 'none'; n += 1; } catch (e) {}
  });
  return n;
})()
"""


def dismiss_modal(page: Page) -> dict[str, Any]:
    """关闭/隐藏页面登录弹窗等遮罩，返回 {clicked, hidden}。"""
    res = page.evaluate(_DISMISS_JS)
    if not isinstance(res, dict):
        return {"clicked": 0, "hidden": 0}
    return res


def hide_danmaku(page: Page) -> int:
    """关闭/隐藏页面弹幕，返回处理元素数。"""
    try:
        res = page.evaluate(_HIDE_DANMAKU_JS)
        return int(res or 0)
    except Exception:
        return 0


def prepare_page(page: Page, viewport: tuple[int, int] | None = None) -> None:
    """页面就绪：放大视口（默认 1920×1080）→ 关登录弹窗 → 关弹幕。"""
    if viewport:
        widen_viewport(page, viewport[0], viewport[1])
    try:
        dismiss_modal(page)
    except Exception:
        pass
    try:
        hide_danmaku(page)
    except Exception:
        pass


# ---------------------------------------------------------------------------
# 结构化元数据（aweme detail）
# ---------------------------------------------------------------------------

# 从页面内嵌的 aweme 详情 JSON（__INITIAL_STATE__ / _ROUTER_DATA 深搜）或 detail 接口，
# 抽取视频结构化元数据（点赞/评论/收藏/转发/发布时间/封面/作者/团购等字段）。
_FETCH_AWEME_META_JS = r"""
(async () => {
  const id = (location.pathname.match(/\/video\/(\d+)/) || [])[1]
    || new URLSearchParams(location.search).get('modal_id')
    || '';
  let detail = null;

  // 1) 深搜页面全局对象里的 aweme_detail（有 aweme_id + statistics 的对象）。
  //    精选页（/jingxuan?modal_id=…）列表里可能含多个视频，优先精确匹配目标 aweme_id。
  const found = [];
  let exact = null;
  const deep = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.aweme_id && node.statistics) {
      if (id && String(node.aweme_id) === id) exact = node;
      else found.push(node);
    }
    for (const k in node) {
      try { if (node[k] && typeof node[k] === 'object') deep(node[k]); } catch (e) {}
    }
  };
  try { deep(window.__INITIAL_STATE__, found); } catch (e) {}
  try { if (window._ROUTER_DATA) deep(window._ROUTER_DATA, found); } catch (e) {}
  if (exact) detail = exact;
  else if (found.length) detail = found[0];

  // 2) 页面里没有就调 detail 接口（偶发失败，重试几次）
  if (!detail && id) {
    for (let i = 0; i < 4 && !detail; i++) {
      try {
        const u = '/aweme/v1/web/aweme/detail/?aweme_id=' + id +
          '&device_platform=webapp&aid=6383&channel=channel_pc_web';
        const r = await fetch(u, {credentials: 'include', headers: {'accept': 'application/json'}});
        if (r.ok) { const j = await r.json(); detail = j.aweme_detail || j; }
      } catch (e) {}
      if (!detail && i < 3) { await new Promise((res) => setTimeout(res, 600)); }
    }
  }
  if (!detail) return {ok:false, reason:'no aweme_detail in page state nor API'};

  const st = detail.statistics || {};
  const author = detail.author || {};
  const video = detail.video || {};
  const url0 = (x) => (x && Array.isArray(x.url_list) && x.url_list[0]) || (x && x.url) || '';
  const s = (v) => (v == null ? '' : String(v));

  return {
    ok: true,
    meta: {
      aweme_id: detail.aweme_id || id,
      avatar_larger: url0(author.avatar_larger),
      collect_count: s(st.collect_count),
      comment_count: s(st.comment_count),
      good_count: s(st.digg_count ?? st.good_count),   // 点赞（精确）
      share_count: s(st.share_count),
      create_time: s(detail.create_time),
      create_time_milli: s(detail.create_time_milli),
      dynamic_cover: url0(video.dynamic_cover) || url0(video.cover),
      origin_cover: url0(video.origin_cover) || url0(video.cover),
      play_url: url0(video.play_addr_h264) || url0(video.play_addr) || url0(video.download_addr),  // 播放直链（mp4）
      play_265_url: url0(video.play_addr_265),   // H.265 播放直链（mp4，体积更小）
      video_duration_ms: s(video.duration),      // 视频时长（毫秒）
      video_ratio: s(video.ratio),               // 分辨率档位，如 1080p
      video_width: s(video.width), video_height: s(video.height),
      gmv: s(detail.gmv), sales: s(detail.sales),
      range_gmv: s(detail.range_gmv), range_sales: s(detail.range_sales),
      is_related_ec: s(detail.is_related_ec), is_with_goods: s(detail.is_with_goods),
      last_update_time: s(detail.last_update_time),
      ranking: s(detail.ranking), ranking_increment: s(detail.ranking_increment),
      recent_good_grow: s(detail.recent_good_grow),
      share_url: s(detail.share_url),
      show_type: s(detail.show_type),
      skus: Array.isArray(detail.skus) ? detail.skus : [],
      // —— 扩展：本地生活/团购/电商/位置 + 作者明细 + 描述 ——
      desc: s(detail.desc),
      poi_info: detail.poi_info || null,
      anchor_info: detail.anchor_info || null,
      promotion_info: detail.promotion_info || null,
      commerce_info: detail.commerce_info || null,
      geofencing: Array.isArray(detail.geofencing) ? detail.geofencing : [],
      author: {
        nickname: author.nickname || '',
        sec_uid: author.sec_uid || '',
        short_id: author.short_id || '',
        follower_count: s(author.follower_count),
        favoriting_count: s(author.favoriting_count),
        signature: author.signature || '',
        avatar_url: url0(author.avatar_thumb) || url0(author.avatar_larger),
      },
    },
  };
})()
"""


def fetch_meta_page(page: Page) -> dict[str, Any] | None:
    """抽取视频结构化元数据（aweme detail 字段），取不到返回 None。"""
    res = page.evaluate(_FETCH_AWEME_META_JS)
    if not isinstance(res, dict) or not res.get("ok"):
        return None
    return res["meta"]


# ---------------------------------------------------------------------------
# 评论区（含置顶）
# ---------------------------------------------------------------------------

# 用 comment list 接口取视频评论（取前 count 条，含置顶 is_top / 点赞数 / 回复数）。
_FETCH_COMMENTS_JS = r"""
(async () => {
  const id = (location.pathname.match(/\/video\/(\d+)/) || [])[1]
    || new URLSearchParams(location.search).get('modal_id')
    || '';
  if (!id) return {ok:false, reason:'no video id'};
  try {
    const u = '/aweme/v1/web/comment/list/?aweme_id=' + id +
      '&cursor=0&count=20&item_type=0&insert_type=0&scene=0&publish_sort=0&sort_type=0&limit=20';
    const r = await fetch(u, {credentials:'include', headers:{'accept':'application/json'}});
    if (!r.ok) return {ok:false, reason:'comment API ' + r.status};
    const j = await r.json();
    const list = (j.comments || []).filter(Boolean).map((c, i) => ({
      seq: i,
      comment_id: c.comment_id || '',
      user_name: (c.user || {}).nickname || '',
      user_id: (c.user || {}).uid || '',
      text: (c.text || '').replace(/\n/g, ' '),
      digg_count: (c.digg_count != null ? String(c.digg_count) : ''),
      create_time: (c.create_time != null ? String(c.create_time) : ''),
      is_top: c.is_top ? 1 : 0,
      reply_comment_total: (c.reply_comment_total != null ? String(c.reply_comment_total) : ''),
    }));
    return {ok:true, comments: list};
  } catch (e) {
    return {ok:false, reason:String((e && e.message) || e)};
  }
})()
"""


def fetch_comments_page(page: Page, count: int = 10) -> list[dict[str, Any]]:
    """取视频评论区前 N 条（含置顶），取不到返回空列表。"""
    res = page.evaluate(_FETCH_COMMENTS_JS)
    if not isinstance(res, dict) or not res.get("ok"):
        return []
    comments = res.get("comments") or []
    return comments[:count]


# ---------------------------------------------------------------------------
# 区域定位（DOM 精确裁剪，替代归一化坐标，解决「获赞被遮挡」）
# ---------------------------------------------------------------------------

# 作者信息块（用户名 + 粉丝/获赞统计行）：定位统计行容器，并向上并入作者昵称链接，
# 返回 bounding rect + 视口尺寸（vw/vh），由 extract.py 按截图尺寸缩放后裁剪。
# 这样裁剪结果不受视口漂移 / 导航栏 / 弹幕遮挡影响（弹幕在视频区，作者块在右轨道顶部）。
_LOCATE_AUTHOR_JS = r"""
(() => {
  // 1) 作者统计行：找同时含「粉丝」「获赞」的最小可见容器
  let stats = null, bestArea = Infinity;
  document.querySelectorAll('div,span,section,p').forEach((el) => {
    const t = (el.textContent || '').replace(/\s+/g, '');
    if (t.includes('粉丝') && t.includes('获赞') && t.length < 80) {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        const a = r.width * r.height;
        if (a < bestArea) { bestArea = a; stats = r; }
      }
    }
  });
  if (!stats) return null;
  // 2) 向上找最近的作者主页链接（昵称），把框扩到包含昵称
  let nick = null, nickDist = Infinity;
  document.querySelectorAll('a[href*="/user/"]').forEach((a) => {
    const r = a.getBoundingClientRect();
    if (r.width > 0 && r.height > 0 && r.bottom <= stats.top + 30) {
      const d = stats.top - r.bottom;
      if (d >= -10 && d < nickDist) { nickDist = d; nick = r; }
    }
  });
  const m = 12;  // 四周留边
  const top = nick ? Math.min(nick.top, stats.top) : stats.top;
  const right = nick ? Math.max(nick.right, stats.right) : stats.right;
  return {
    x1: Math.max(0, Math.round(stats.left) - m),
    y1: Math.max(0, Math.round(top) - m),
    x2: Math.round(right) + m,
    y2: Math.round(stats.bottom) + m,
    vw: window.innerWidth,
    vh: window.innerHeight,
  };
})()
"""


def locate_region(page: Page, name: str) -> dict[str, Any] | None:
    """用 DOM 定位指定区域的像素框（含视口尺寸 vw/vh，供截图缩放换算）。

    当前支持 ``author_info``（作者统计行）；其他区域返回 None，由 extract.py
    回退到 platforms.json 的归一化坐标。
    """
    if name != "author_info":
        return None
    res = page.evaluate(_LOCATE_AUTHOR_JS)
    if not isinstance(res, dict):
        return None
    return res


# ---------------------------------------------------------------------------
# 视频流下载：mp4 直链为主，m3u8 分片为兜底
# ---------------------------------------------------------------------------

# 播放直链带签名且要求携带浏览器上下文（cookie/referer），用 page.request（走真实浏览器）下载。
_DL_HEADERS = {"Referer": "https://www.douyin.com/", "Accept": "*/*"}


def _is_m3u8(url: str, resp: Any) -> bool:
    """判断响应是否为 HLS(m3u8)：URL 后缀或 Content-Type，或正文以 #EXTM3U 开头。"""
    if ".m3u8" in url.lower():
        return True
    try:
        ct = (resp.headers or {}).get("content-type", "") or ""
        if "mpegurl" in ct or "hls" in ct:
            return True
        body = resp.body()
        return body[:7] == b"#EXTM3U"
    except Exception:
        return False


def _download_m3u8(page: Page, url: str, out_path: str | Path) -> int:
    """下载 m3u8：解析分片列表，逐片用 page.request 下载后合并。返回总字节数。"""
    from urllib.parse import urljoin

    resp = page.request.get(url, headers=_DL_HEADERS, timeout=60_000)
    if not resp.ok:
        raise RuntimeError(f"m3u8 主清单请求失败: {resp.status}")
    text = resp.text()
    if not text.startswith("#EXTM3U"):
        raise RuntimeError("非 m3u8 主清单")
    chunks: list[bytes] = []
    seg_url: str | None = None
    for line in text.splitlines():
        line = line.strip()
        if line.startswith("#"):
            continue
        if line:
            seg_url = urljoin(url, line)
            sresp = page.request.get(seg_url, headers=_DL_HEADERS, timeout=60_000)
            if not sresp.ok:
                raise RuntimeError(f"分片下载失败 {sresp.status}: {seg_url[:60]}")
            chunks.append(sresp.body())
    data = b"".join(chunks)
    out = Path(out_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(data)
    return len(data)


def download_video(
    page: Page,
    url: str,
    out_path: str | Path,
    prefer_h264: bool = True,
) -> Path:
    """下载视频流到本地。

    - mp4 直链：直接取响应字节落盘（.mp4）；
    - m3u8：解析分片逐片下载合并（.ts）。
    用 ``page.request``（带浏览器 cookie / 签名）绕过防盗链。
    返回落盘路径。
    """
    out = Path(out_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    resp = page.request.get(url, headers=_DL_HEADERS, timeout=120_000)
    if not resp.ok:
        raise RuntimeError(f"视频流请求失败: {resp.status} {url[:60]}")
    if _is_m3u8(url, resp):
        out = out.with_suffix(".ts")
        _download_m3u8(page, url, out)
        return out
    data = resp.body()
    if not data:
        raise RuntimeError("视频流为空")
    out.write_bytes(data)
    return out


def download_video_page(
    page: Page,
    out_path: str | Path,
    meta: dict[str, Any] | None = None,
    prefer_h264: bool = True,
) -> Path | None:
    """用当前页面下载视频 mp4：从 meta.play_url 拿直链（没有则重新抽 meta），落盘后返回路径。

    优先 H.264 直链；拿不到返回 None。
    """
    m = meta or fetch_meta_page(page) or {}
    url = m.get("play_url") if prefer_h264 else (m.get("play_265_url") or m.get("play_url"))
    if not url:
        return None
    try:
        return download_video(page, url, out_path, prefer_h264=prefer_h264)
    except Exception:
        # H.264 失败可试 H.265 兜底
        alt = m.get("play_265_url") or m.get("play_url")
        if alt and alt != url:
            return download_video(page, alt, out_path, prefer_h264=False)
        raise
