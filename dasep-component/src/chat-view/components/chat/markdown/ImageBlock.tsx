import { memo, useEffect, useMemo, useRef, useState } from "react";
import md from "./markdown.module.scss";
import { blurhashToDataURL } from "./blurhash";
import { getDefaultLogger, sanitizeValue } from '@dasep-ai/common'

const log = getDefaultLogger("dasep-ui.markdown-image")

/**
 * 解析图片地址上**可插拔**的占位元数据：`https://.../a.png#blurhash=<hash>`。
 * 后端一旦在图片地址上附带该片段，前端无需改动即启用 blurhash 占位；
 * 没有该片段则退回纯骨架占位（不报错、不影响加载）。
 */
function parseSource(src: string): { url: string; blurhash: string | null } {
  const idx = src.indexOf("#blurhash=");
  if (idx < 0) return { url: src, blurhash: null };
  const hash = new URLSearchParams(src.slice(idx + 1)).get("blurhash");
  return { url: src.slice(0, idx), blurhash: hash || null };
}

/** Markdown 图片：懒加载（进视口才请求）+ blurhash/骨架占位 + 点击放大 lightbox。
 *  - 加载成功：淡入显示图片
 *  - 加载失败：退化为原始 URL 纯文本（与 FileLink 本地文件找不到时一致） */
function ImageBlock({ src, alt }: { src: string; alt: string }) {
  const { url, blurhash } = useMemo(() => parseSource(src), [src]);
  // blurhash 解码结果（null = 无 hash / 解码失败 → 用骨架）。
  const placeholder = useMemo(
    () => (blurhash ? blurhashToDataURL(blurhash) : null),
    [blurhash],
  );
  const frameRef = useRef<HTMLSpanElement | null>(null);
  // 只有进入（近）视口才开始加载：与虚拟列表配合，长会话里离屏图片不发请求。
  const [visible, setVisible] = useState(false);
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  const [zoom, setZoom] = useState(false);

  useEffect(() => {
    const el = frameRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setVisible(true); // 不支持 IO（老 WebView）：直接加载，行为等同优化前
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          io.disconnect();
        }
      },
      { rootMargin: "400px 0px" }, // 提前 400px 预加载，滚动到时不空窗
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  if (state === "failed") {
    return (
      <span className={md.plainLinkText} title={url}>
        {alt || url}
      </span>
    );
  }

  const pending = state !== "ready";

  return (
    <>
      <span ref={frameRef} className={md.imgFrame}>
        {pending &&
          (placeholder ? (
            <img className={md.imgPh} src={placeholder} alt="" aria-hidden="true" />
          ) : (
            <span className={md.imgSkel} aria-hidden="true" />
          ))}
        {visible && (
          <img
            className={pending ? md.imgPending : md.img}
            src={url}
            alt={alt || "图片"}
            loading="lazy"
            decoding="async"
            referrerPolicy="no-referrer"
            onLoad={() => { setState("ready"); log.debug("图片加载完成", { op: "load", where: "chat/markdown/ImageBlock.tsx#onLoad", fields: { src: sanitizeValue(url), alt } }); }}
            onError={() => { setState("failed"); log.warn("图片加载失败，降级为纯文本", { op: "load", where: "chat/markdown/ImageBlock.tsx#onError", fields: { src: sanitizeValue(url), alt } }); }}
            onClick={() => state === "ready" && setZoom(true)}
          />
        )}
      </span>
      {zoom && (
        <div className={md.lightbox} onClick={() => setZoom(false)} role="presentation">
          <img className={md.lightboxImg} src={url} alt={alt || "图片"} loading="lazy" decoding="async" />
          <button className={md.lbClose} aria-label="关闭" onClick={() => setZoom(false)}>
            ×
          </button>
        </div>
      )}
    </>
  );
}

const ImageBlockMemo = memo(ImageBlock);
export { ImageBlockMemo as ImageBlock };
