import { useState } from "react";
import md from "./markdown.module.scss";

/** Markdown 图片：懒加载 + loading/failed 三态 + 点击放大 lightbox。
 * 仅 http/https 图片（协议白名单在解析层已过滤）。 */
export function ImageBlock({ src, alt }: { src: string; alt: string }) {
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  const [zoom, setZoom] = useState(false);
  return (
    <>
      <span className={md.imgFrame}>
        {state !== "failed" && (
          <img
            className={md.img}
            src={src}
            alt={alt || "图片"}
            loading="lazy"
            decoding="async"
            referrerPolicy="no-referrer"
            onLoad={() => setState("ready")}
            onError={() => setState("failed")}
            onClick={() => state === "ready" && setZoom(true)}
          />
        )}
        {state !== "ready" && (
          <span className={md.imgStatus} role="status">
            {state === "loading" ? "加载中…" : "图片加载失败"}
          </span>
        )}
      </span>
      {zoom && (
        <div className={md.lightbox} onClick={() => setZoom(false)} role="presentation">
          <img className={md.lightboxImg} src={src} alt={alt || "图片"} />
          <button className={md.lbClose} aria-label="关闭" onClick={() => setZoom(false)}>
            ×
          </button>
        </div>
      )}
    </>
  );
}
